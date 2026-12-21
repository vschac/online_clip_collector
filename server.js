#!/usr/bin/env node
// Online Clip Collector — local dashboard for gathering clips for TouchDesigner.
// Zero dependencies: Node built-ins only. The heavy lifting is done by yt-dlp,
// gallery-dl, ffmpeg/ffprobe and sips, spawned with argument arrays (never a shell).
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const { spawn, execFile } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');

const APP_DIR = __dirname;
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const CONFIG_PATH = path.join(APP_DIR, 'config.json');
const NO_OPEN = process.argv.includes('--no-open');

// Make Homebrew binaries reachable even when launched outside a login shell.
process.env.PATH = ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH].join(':');

// ───────────────────────────── config ─────────────────────────────

const DEFAULTS = {
  port: 7777,
  libraryRoot: '~/Desktop/TD/clips',
  watchDirs: ['~/Desktop'],
  watchPattern: '^(Screen Recording|Screenshot) .*\\.(mov|mp4|png|jpg)$',
  osc: { enabled: true, host: '127.0.0.1', port: 7000, address: '/clipdash/new' },
  bin: { ytdlp: 'yt-dlp', galleryDl: 'gallery-dl', ffmpeg: 'ffmpeg', ffmpegHap: '', ffprobe: 'ffprobe', sips: '/usr/bin/sips' },
  cookiesFromBrowser: '',
  pinned: [],      // 9 hotkey slots: folder rel or null
  keysSeen: null,   // top-level folders already offered a hotkey (null = never synced)
  autoConvert: {},
  lastFolder: '',
  token: '',
};

function expandHome(p) { return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p; }

function loadConfig() {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') { console.error(`config.json is not valid JSON: ${e.message}`); process.exit(1); }
  }
  const c = { ...DEFAULTS, ...user, osc: { ...DEFAULTS.osc, ...user.osc }, bin: { ...DEFAULTS.bin, ...user.bin } };
  if (!c.token) c.token = crypto.randomBytes(12).toString('hex');
  return c;
}
const cfg = loadConfig();
cfg.pinned = Array.from({ length: 9 }, (_, i) => typeof cfg.pinned[i] === 'string' ? cfg.pinned[i] : null);
function saveConfig() { fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n'); }
saveConfig();

// Library and inbox paths can change at runtime from Settings (see openLibrary / watchInbox).
let LIB, META_DIR, THUMB_DIR, PROXY_DIR, TMP_DIR, META_FILE, INDEX_FILE;
let WATCH_DIRS = cfg.watchDirs.map(d => path.resolve(expandHome(d)));
const INBOX_RE = new RegExp(cfg.watchPattern, 'i');

// ───────────────────────────── helpers ─────────────────────────────

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => new HttpError(400, msg);

const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi', '.mxf', '.gif', '.mpg', '.mpeg', '.ts', '.flv', '.wmv', '.3gp', '.notchlc']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif', '.heic', '.heif', '.tif', '.tiff', '.bmp', '.exr']);
const AUDIO_EXT = new Set(['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.aiff', '.aif']);
const SIPS_EXT = new Set(['.heic', '.heif', '.avif']);
const BROWSER_VIDEO_CODECS = new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1']);
const BROWSER_IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp']);
const HIDDEN_RE = /^\.|\.(part|ytdl|temp|tmp)$|^Icon\r$/i;

function kindOf(name) {
  const ext = path.extname(name).toLowerCase();
  if (ext === '.gif') return 'video';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (IMAGE_EXT.has(ext)) return 'image';
  if (AUDIO_EXT.has(ext)) return 'audio';
  return 'other';
}

function within(base, p) { return p === base || p.startsWith(base + path.sep); }

function libPath(rel = '') {
  if (typeof rel !== 'string') throw bad('bad path');
  const p = path.resolve(LIB, '.' + path.sep + rel);
  if (!within(LIB, p) || within(META_DIR, p)) throw bad('path outside library');
  return p;
}
function relOf(abs) { return path.relative(LIB, abs).split(path.sep).join('/'); }

function refToAbs(ref) {
  if (typeof ref !== 'string') throw bad('bad ref');
  if (ref.startsWith('lib:')) return libPath(ref.slice(4));
  const m = /^inbox:(\d+):(.+)$/.exec(ref);
  if (m) {
    const dir = WATCH_DIRS[+m[1]], name = m[2];
    if (!dir || name.includes('/') || name === '..' || !INBOX_RE.test(name)) throw bad('bad inbox ref');
    return path.join(dir, name);
  }
  throw bad('bad ref');
}
function absToRef(abs) {
  if (within(LIB, abs)) return 'lib:' + relOf(abs);
  const i = WATCH_DIRS.indexOf(path.dirname(abs));
  if (i >= 0) return `inbox:${i}:${path.basename(abs)}`;
  return null;
}

function safeName(name) {
  const n = String(name || '').replace(/[\/\x00-\x1f]/g, '_').replace(/^\.+/, '').trim().slice(0, 200);
  if (!n) throw bad('bad name');
  return n;
}

async function exists(p) { try { await fsp.access(p); return true; } catch { return false; } }

async function uniquePath(p) {
  if (!(await exists(p))) return p;
  const ext = path.extname(p), base = p.slice(0, p.length - ext.length);
  for (let i = 2; ; i++) { const c = `${base} ${i}${ext}`; if (!(await exists(c))) return c; }
}

async function moveFile(src, dest) {
  try { await fsp.rename(src, dest); }
  catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fsp.cp(src, dest, { recursive: true, preserveTimestamps: true });
    await fsp.rm(src, { recursive: true });
  }
}

function run(bin, args, { timeout = 60000 } = {}) {
  return new Promise(resolve => {
    execFile(bin, args, { timeout, maxBuffer: 64 << 20 }, (err, stdout, stderr) =>
      resolve({ ok: !err, code: err && err.code, stdout, stderr }));
  });
}

function limiter(n) {
  let active = 0; const q = [];
  const next = () => {
    if (active >= n || !q.length) return;
    active++;
    const { fn, res, rej } = q.shift();
    Promise.resolve().then(fn).then(res, rej).finally(() => { active--; next(); });
  };
  return fn => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); });
}

function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
function cacheKey(abs, st) { return crypto.createHash('sha1').update(`${abs}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 20); }
function shQuote(s) { return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`; }

// ───────────────────────────── capabilities ─────────────────────────────

const caps = { encoders: new Set(), hapEncoders: new Set(), ytdlp: null, galleryDl: null, ffmpeg: null, sips: false };

async function detectCaps() {
  const enc = async bin => {
    const r = await run(bin, ['-hide_banner', '-encoders']);
    return new Set(r.ok ? [...r.stdout.matchAll(/^\s*[VAS][\w.]{5}\s+(\S+)/gm)].map(m => m[1]) : []);
  };
  const ver = async (bin, args) => { const r = await run(bin, args); return r.ok ? r.stdout.trim().split('\n')[0] : null; };
  caps.encoders = await enc(cfg.bin.ffmpeg);
  // A Snappy-enabled ffmpeg (brew install ffmpeg-full, keg-only) is picked up automatically for HAP.
  if (!cfg.bin.ffmpegHap && !caps.encoders.has('hap')) {
    for (const c of ['/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg', '/usr/local/opt/ffmpeg-full/bin/ffmpeg']) {
      if (await exists(c) && (await enc(c)).has('hap')) { cfg.bin.ffmpegHap = c; saveConfig(); break; }
    }
  }
  caps.hapEncoders = cfg.bin.ffmpegHap ? await enc(cfg.bin.ffmpegHap) : caps.encoders;
  caps.ffmpeg = await ver(cfg.bin.ffmpeg, ['-hide_banner', '-version']);
  caps.ytdlp = await ver(cfg.bin.ytdlp, ['--version']);
  caps.galleryDl = await ver(cfg.bin.galleryDl, ['--version']);
  caps.sips = await exists(cfg.bin.sips);
}

function hasEncoder(name) { return name === 'hap' ? caps.hapEncoders.has('hap') : caps.encoders.has(name); }

// ───────────────────────────── presets ─────────────────────────────

const HAP_HINT = 'Your ffmpeg has no HAP encoder (built without Snappy). Run `brew install ffmpeg-full`, then Settings → Re-check tools.';
const PRESETS = {
  hap:         { label: 'HAP',            group: 'TouchDesigner playback', kind: 'video', ext: '.mov', enc: 'hap', mult: 4, audio: 'pcm', args: ['-c:v', 'hap', '-format', 'hap', '-chunks', '4'], desc: 'GPU-decoded. Best scrubbing & reverse playback in TD.' },
  hap_alpha:   { label: 'HAP Alpha',      group: 'TouchDesigner playback', kind: 'video', ext: '.mov', enc: 'hap', mult: 4, audio: 'pcm', args: ['-c:v', 'hap', '-format', 'hap_alpha', '-chunks', '4'], desc: 'HAP with transparency (~2× size).' },
  hap_q:       { label: 'HAP Q',          group: 'TouchDesigner playback', kind: 'video', ext: '.mov', enc: 'hap', mult: 4, audio: 'pcm', args: ['-c:v', 'hap', '-format', 'hap_q', '-chunks', '4'], desc: 'Higher quality HAP (~2× size).' },
  prores_hq:   { label: 'ProRes 422 HQ',  group: 'Mastering',              kind: 'video', ext: '.mov', enc: 'prores_videotoolbox', mult: 2, audio: 'pcm', args: ['-c:v', 'prores_videotoolbox', '-profile:v', 'hq'], desc: 'Hardware-encoded ProRes. Edit-friendly.' },
  prores_4444: { label: 'ProRes 4444',    group: 'Mastering',              kind: 'video', ext: '.mov', enc: 'prores_ks', mult: 2, audio: 'pcm', args: ['-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-vendor', 'apl0'], desc: 'ProRes with alpha.' },
  h264:        { label: 'H.264 MP4',      group: 'Share / archive',        kind: 'video', ext: '.mp4', enc: 'h264_videotoolbox', mult: 2, audio: 'aac', args: ['-c:v', 'h264_videotoolbox', '-q:v', '65', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1', '-movflags', '+faststart'], desc: 'Small. Poor scrubbing in TD.' },
  h265:        { label: 'H.265 MP4',      group: 'Share / archive',        kind: 'video', ext: '.mp4', enc: 'hevc_videotoolbox', mult: 2, audio: 'aac', args: ['-c:v', 'hevc_videotoolbox', '-q:v', '60', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-movflags', '+faststart'], desc: 'Smaller still. Poor scrubbing in TD.' },
  png_seq:     { label: 'PNG sequence',   group: 'Frames',                 kind: 'video', seq: 'png', enc: 'png', mult: 1, args: ['-c:v', 'png'], desc: 'Lossless frames, keeps alpha.' },
  jpg_seq:     { label: 'JPG sequence',   group: 'Frames',                 kind: 'video', seq: 'jpg', enc: 'mjpeg', mult: 2, args: ['-c:v', 'mjpeg', '-q:v', '2'], desc: 'Small frames, no alpha.' },
  exr_seq:     { label: 'EXR sequence',   group: 'Frames',                 kind: 'video', seq: 'exr', enc: 'exr', mult: 1, args: ['-c:v', 'exr', '-compression', 'zip16'], desc: 'Float frames for HDR work.' },
  wav:         { label: 'Audio → WAV',    group: 'Audio',                  kind: 'audio', ext: '.wav', enc: 'pcm_s16le', desc: 'For the Audio File In CHOP.' },
  img_png:     { label: 'Image → PNG',    group: 'Stills',                 kind: 'image', ext: '.png', enc: 'png', desc: 'webp/heic/avif → PNG.' },
  img_jpg:     { label: 'Image → JPG',    group: 'Stills',                 kind: 'image', ext: '.jpg', enc: 'mjpeg', desc: 'Any still → JPG.' },
};

function presetList() {
  return Object.entries(PRESETS).map(([key, p]) => {
    const available = hasEncoder(p.enc);
    return { key, label: p.label, group: p.group, kind: p.kind, desc: p.desc, available,
      hint: available ? '' : (p.enc === 'hap' ? HAP_HINT : `ffmpeg encoder "${p.enc}" not available.`) };
  });
}

// ───────────────────────────── metadata (ffprobe) ─────────────────────────────

let metaCache = {}, sourceIndex = {};
const saveMeta = debounce(() => fsp.writeFile(META_FILE, JSON.stringify(metaCache)).catch(() => {}), 1000);
const saveIndex = debounce(() => fsp.writeFile(INDEX_FILE, JSON.stringify(sourceIndex, null, 1)).catch(() => {}), 300);

function parseRate(s) { if (!s) return 0; const [a, b] = String(s).split('/').map(Number); return b ? a / b : (a || 0); }
const HAP_TAGS = { Hap1: 'HAP', Hap5: 'HAP Alpha', HapY: 'HAP Q', HapM: 'HAP Q Alpha', HapA: 'HAP Alpha-only' };

function summarize(j, abs) {
  const streams = j.streams || [];
  const v = streams.find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const a = streams.find(s => s.codec_type === 'audio');
  const ext = path.extname(abs).toLowerCase();
  const fmt = (j.format && j.format.format_name) || '';
  const dur = parseFloat(j.format && j.format.duration) || parseFloat(v && v.duration) || 0;
  const isImage = !!v && (IMAGE_EXT.has(ext) || /_pipe$|^image2$/.test(fmt)) && ext !== '.gif';
  const kind = isImage ? 'image' : v ? 'video' : a ? 'audio' : kindOf(abs);
  const r = parseRate(v && v.r_frame_rate), avg = parseRate(v && v.avg_frame_rate);
  const pix = (v && v.pix_fmt) || '';
  const tag = (v && v.codec_tag_string) || '';
  let codec = v ? v.codec_name : a ? a.codec_name : '';
  let codecLabel = codec;
  if (codec === 'hap') codecLabel = HAP_TAGS[tag] || 'HAP';
  else if (codec === 'prores') codecLabel = `ProRes ${v.profile || ''}`.trim();
  else if (codec === 'h264') codecLabel = 'H.264';
  else if (codec === 'hevc') codecLabel = 'H.265';
  const alpha = /^(yuva|rgba|bgra|argb|abgr|gbrap|ya|pal8)/.test(pix) || tag === 'Hap5' || tag === 'HapM' || (codec === 'prores' && /4444/.test(v.profile || '') && /a/.test(pix.replace('yuv', '')));
  return {
    kind, codec, codecLabel, w: v ? v.width : 0, h: v ? v.height : 0,
    fps: kind === 'video' ? Math.round((avg || r) * 100) / 100 : 0,
    rRate: v ? v.r_frame_rate : '', dur: kind === 'image' ? 0 : dur,
    alpha, vfr: kind === 'video' && r > 0 && avg > 0 && Math.abs(r - avg) / r > 0.02,
    audio: !!a, pix,
    playable: kind === 'video' ? BROWSER_VIDEO_CODECS.has(codec) && !/^(yuv4[24]|gbr|rgb)/.test(pix.replace(/^yuvj?420.*/, '')) : kind === 'image' ? BROWSER_IMAGE_EXT.has(ext) : kind === 'audio',
  };
}

const probeLimit = limiter(6);
async function probe(abs, st) {
  st = st || await fsp.stat(abs);
  const c = metaCache[abs];
  if (c && c.mtime === st.mtimeMs && c.size === st.size) return c.meta;
  return probeLimit(async () => {
    const r = await run(cfg.bin.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '--', abs], { timeout: 20000 });
    let meta = null;
    if (r.ok) { try { meta = summarize(JSON.parse(r.stdout), abs); } catch {} }
    if (!meta) meta = { kind: kindOf(abs), playable: false };
    metaCache[abs] = { mtime: st.mtimeMs, size: st.size, meta };
    saveMeta();
    return meta;
  });
}

async function fileEntry(abs, st) {
  st = st || await fsp.stat(abs);
  const meta = await probe(abs, st);
  const src = sourceIndex[abs];
  return { ref: absToRef(abs), name: path.basename(abs), path: abs, size: st.size, mtime: st.mtimeMs, ...meta, source: src ? src.url : '' };
}

// ───────────────────────────── thumbnails & proxies ─────────────────────────────

const thumbLimit = limiter(3), proxyLimit = limiter(1);
const inflight = new Map();
function once(key, fn) {
  if (!inflight.has(key)) inflight.set(key, fn().finally(() => inflight.delete(key)));
  return inflight.get(key);
}

async function getThumb(abs) {
  const st = await fsp.stat(abs);
  const out = path.join(THUMB_DIR, cacheKey(abs, st) + '.jpg');
  if (await exists(out)) return out;
  return once(out, () => thumbLimit(async () => {
    const meta = await probe(abs, st);
    const ext = path.extname(abs).toLowerCase();
    let r;
    if (SIPS_EXT.has(ext) && caps.sips) {
      r = await run(cfg.bin.sips, ['-Z', '480', '-s', 'format', 'jpeg', abs, '--out', out]);
    } else if (meta.kind === 'video' || meta.kind === 'image') {
      // Seeking a single still image (even to 0) can drop its only frame, so only seek real videos.
      const t = meta.kind === 'video' && meta.dur > 1 ? Math.min(meta.dur * 0.1, 10) : 0;
      r = await run(cfg.bin.ffmpeg, ['-v', 'error', '-y', ...(t ? ['-ss', String(t)] : []), '-i', abs, '-frames:v', '1',
        '-vf', "scale='min(480,iw)':-2", '-q:v', '5', out], { timeout: 30000 });
    } else throw new HttpError(404, 'no thumbnail');
    if (!r.ok || !(await exists(out))) {
      console.warn(`thumbnail failed for ${abs}: ${(r.stderr || "").trim().split("\n").pop()}`);
      throw new HttpError(500, 'thumbnail failed');
    }
    return out;
  }));
}

async function getProxy(abs) {
  const st = await fsp.stat(abs);
  const out = path.join(PROXY_DIR, cacheKey(abs, st) + '.mp4');
  if (await exists(out)) return out;
  return once(out, () => proxyLimit(async () => {
    const tmp = out + '.tmp.mp4';
    const r = await run(cfg.bin.ffmpeg, ['-v', 'error', '-y', '-i', abs, '-map', '0:v:0',
      '-vf', "scale=-2:'trunc(min(480,ih)/2)*2'", '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28',
      '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart', tmp], { timeout: 15 * 60000 });
    if (!r.ok) { await fsp.rm(tmp, { force: true }); throw new HttpError(500, 'proxy failed'); }
    await fsp.rename(tmp, out);
    return out;
  }));
}

// ───────────────────────────── SSE ─────────────────────────────

const clients = new Set();
function broadcast(msg) {
  const data = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of clients) res.write(data);
}
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20000).unref();

// ───────────────────────────── jobs ─────────────────────────────

const jobs = new Map();
let jobSeq = 0;
const lanes = { download: { max: 2, active: 0 }, encode: { max: 1, active: 0 } };

function jobPublic(j) {
  const { log, ...rest } = j;
  return { ...rest, last: log[log.length - 1] || '' };
}
const emitThrottle = new Map();
function emitJob(j, force) {
  if (!force) {
    if (emitThrottle.has(j.id)) return;
    emitThrottle.set(j.id, setTimeout(() => { emitThrottle.delete(j.id); broadcast({ type: 'job', job: jobPublic(j) }); }, 150));
    return;
  }
  clearTimeout(emitThrottle.get(j.id)); emitThrottle.delete(j.id);
  broadcast({ type: 'job', job: jobPublic(j) });
}

function createJob(lane, title, runner, extra = {}) {
  const job = { id: ++jobSeq, lane, title, status: 'queued', progress: 0, detail: '', outputs: [], log: [], created: Date.now(), ...extra };
  Object.defineProperty(job, '_runner', { value: runner });
  Object.defineProperty(job, '_proc', { value: null, writable: true });
  jobs.set(job.id, job);
  emitJob(job, true);
  pump();
  return job;
}

function pump() {
  for (const [name, lane] of Object.entries(lanes)) {
    while (lane.active < lane.max) {
      const j = [...jobs.values()].find(x => x.lane === name && x.status === 'queued');
      if (!j) break;
      lane.active++;
      j.status = 'running'; j.started = Date.now(); emitJob(j, true);
      Promise.resolve().then(() => j._runner(j))
        .then(() => { if (j.status === 'running') { j.status = 'done'; j.progress = 1; } },
              e => { if (j.status !== 'canceled') { j.status = 'error'; j.detail = String(e && e.message || e).slice(0, 500); } })
        .finally(() => { lane.active--; j.ended = Date.now(); emitJob(j, true); onJobDone(j); pump(); });
    }
  }
}

function pushLog(job, line) { job.log.push(line); if (job.log.length > 300) job.log.splice(0, job.log.length - 300); }

function spawnTracked(job, bin, args, onLine) {
  return new Promise((resolve, reject) => {
    pushLog(job, '$ ' + [bin, ...args].map(shQuote).join(' '));
    const p = spawn(bin, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    job._proc = p;
    const errTail = [];
    const handle = (stream, which) => {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', d => {
        buf += d;
        let i;
        while ((i = buf.search(/[\r\n]/)) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          if (which === 'err') { errTail.push(line); if (errTail.length > 8) errTail.shift(); }
          if (!(onLine && onLine(line, which) === false)) pushLog(job, line);
        }
      });
    };
    handle(p.stdout, 'out'); handle(p.stderr, 'err');
    p.on('error', e => reject(new Error(`${bin}: ${e.code === 'ENOENT' ? 'not installed' : e.message}`)));
    p.on('close', (code, sig) => {
      job._proc = null;
      if (job.status === 'canceled') return reject(new Error('canceled'));
      if (code === 0) return resolve();
      const msg = errTail.filter(l => /error|invalid|unable|failed|not /i.test(l)).pop() || errTail.pop();
      reject(new Error(msg || `exit ${code ?? sig}`));
    });
  });
}

function cancelJob(job) {
  if (job.status === 'queued') { job.status = 'canceled'; emitJob(job, true); return; }
  if (job.status !== 'running') return;
  job.status = 'canceled';
  if (job._proc) { try { process.kill(-job._proc.pid, 'SIGTERM'); } catch { try { job._proc.kill('SIGTERM'); } catch {} } }
  if (job._abort) job._abort.abort();
  emitJob(job, true);
}

function onJobDone(job) {
  if (job.status !== 'done' || !job.outputs.length) return;
  for (const out of job.outputs) {
    if (job.lane === 'download') sourceIndex[out] = { url: job.url, added: Date.now() };
    sendOsc(out, job.lane === 'download' ? 'download' : job.preset);
  }
  if (job.lane === 'download') {
    saveIndex();
    for (const out of job.outputs) maybeAutoConvert(out);
  }
}

// ───────────────────────────── downloads ─────────────────────────────

function parseUrl(u) {
  let url;
  try { url = new URL(String(u).trim()); } catch { throw bad('not a valid URL'); }
  if (!/^https?:$/.test(url.protocol)) throw bad('only http(s) URLs');
  return url;
}
const isPinterest = url => /(^|\.)pinterest\.[a-z.]+$|(^|\.)pin\.it$/.test(url.hostname);
const DIRECT_RE = /\.(mp4|mov|webm|m4v|gif|png|jpe?g|webp|avif|heic)$/i;

function queueDownload(rawUrl, destRel, opts = {}) {
  const url = parseUrl(rawUrl);
  const sections = opts.sections == null ? null : parseSections(opts.sections);
  let destAbs = libPath(destRel || '');
  if (sections && opts.subfolder) destAbs = libPath(relOf(path.join(destAbs, safeName(opts.subfolder) || 'clips')));
  const mode = opts.mode || 'auto';
  const title = url.hostname.replace(/^www\./, '') + url.pathname.slice(0, 60);
  return createJob('download', title, job => runDownload(job, url, destAbs, mode, opts.quality || 'best', sections),
    { url: url.href, dest: relOf(destAbs), kind: 'download', opts: { quality: opts.quality, mode, ...(sections ? { sections } : {}) } });
}

// Time ranges to cut out of a video, as [{ start, end }] in seconds. Files are named by their
// start time to the second, so two clips can't start in the same second.
const MAX_SECTIONS = 100;
function parseSections(list) {
  if (!Array.isArray(list) || !list.length) throw bad('no clips to download');
  if (list.length > MAX_SECTIONS) throw bad(`at most ${MAX_SECTIONS} clips at once`);
  const out = list.map(s => ({ start: Number(s && s.start), end: Number(s && s.end) }));
  for (const s of out) {
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start < 0 || s.end <= s.start) throw bad('invalid clip range');
  }
  out.sort((a, b) => a.start - b.start);
  for (let i = 1; i < out.length; i++) {
    if (Math.floor(out[i].start) === Math.floor(out[i - 1].start)) throw bad(`two clips start at ${fmtTime(out[i].start)}`);
  }
  return out;
}

// Title, length and chapters of one video, for the Clips dialog. Nothing is downloaded.
async function videoInfo(rawUrl) {
  const url = parseUrl(rawUrl);
  const args = ['--no-playlist', '--skip-download', '--no-warnings', '--print', '%(.{id,title,duration,chapters,is_live})j'];
  if (cfg.cookiesFromBrowser) args.push('--cookies-from-browser', cfg.cookiesFromBrowser);
  args.push('--', url.href);
  const r = await run(cfg.bin.ytdlp, args, { timeout: 90000 });
  if (!r.ok) {
    const msg = (r.stderr || '').split('\n').filter(l => /ERROR/.test(l)).pop() || (r.stderr || '').trim().split('\n').pop();
    throw bad((msg || 'yt-dlp could not read this link').replace(/^ERROR:\s*/, '').slice(0, 300));
  }
  let info;
  try { info = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { throw bad('yt-dlp returned no video info'); }
  if (info.is_live) throw bad('this is a live stream; wait until it has ended');
  if (!(info.duration > 0)) throw bad('this link has no video with a known length');
  const chapters = (info.chapters || [])
    .map(c => ({ start: Number(c.start_time), end: Number(c.end_time), title: String(c.title || '') }))
    .filter(c => Number.isFinite(c.start) && c.end > c.start);
  return { url: url.href, id: info.id, title: info.title || '', duration: info.duration, chapters };
}

async function runDownload(job, url, destAbs, mode, quality, sections) {
  await fsp.mkdir(destAbs, { recursive: true });
  // Clips and MP3s always go through yt-dlp (it also handles direct file links), never gallery-dl.
  if (sections || quality === 'mp3') return ytdlp(job, url, destAbs, quality, sections);
  if (mode === 'direct' || (mode === 'auto' && DIRECT_RE.test(url.pathname) && !isPinterest(url))) return directDownload(job, url, destAbs);
  const pin = isPinterest(url);
  const isPinItem = pin && /\/pin\//.test(url.pathname);
  const useGallery = mode === 'images' || (mode === 'auto' && pin && !isPinItem && caps.galleryDl);
  if (useGallery) return galleryDl(job, url, destAbs);
  try {
    await ytdlp(job, url, destAbs, quality);
    if (!job.outputs.length && pin && caps.galleryDl) throw new Error('no video');
  } catch (e) {
    if (job.status === 'canceled' || !pin || !caps.galleryDl) throw e;
    pushLog(job, `yt-dlp found no video (${e.message}); trying gallery-dl for images…`);
    job.detail = 'trying gallery-dl'; job.progress = 0; emitJob(job);
    await galleryDl(job, url, destAbs);
  }
}

const YT_QUALITY = {
  // Highest resolution, but prefer H.264/AAC when it exists at that resolution (AV1/VP9 don't play in TD).
  best:  ['-f', 'bv*+ba/b', '-S', 'res,fps,vcodec:h264,acodec:m4a', '--merge-output-format', 'mp4/mkv'],
  td1080: ['-f', 'bv*+ba/b', '-S', 'res:1080,vcodec:h264,acodec:m4a', '--merge-output-format', 'mp4'],
  noaudio: ['-f', 'bv*/b'],
  audio: ['-f', 'ba/b', '-x', '--audio-format', 'wav'],
  // Best VBR MP3 (about 220–260 kbps), with title and artist written into its tags.
  mp3: ['-f', 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '0', '--embed-metadata'],
};

async function ytdlp(job, url, destAbs, quality, sections) {
  const args = [
    '--newline', '--progress', '--no-playlist', '--no-mtime',
    '-P', destAbs, '-P', `temp:${TMP_DIR}`,
    '-o', sections ? '%(title).80B [%(id)s] %(section_start>%H-%M-%S)s.%(ext)s' : '%(title).80B [%(id)s].%(ext)s',
    ...(YT_QUALITY[quality] || YT_QUALITY.best),
    '--progress-template', 'download:PROG %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s',
    '--print', 'before_dl:TITLE %(title)s',
    '--print', 'after_move:FILE %(filepath)s',
  ];
  // Only the clip ranges are fetched. Cutting at exact frames re-encodes each clip (to H.264 for mp4).
  for (const s of sections || []) args.push('--download-sections', `*${s.start.toFixed(3)}-${s.end.toFixed(3)}`);
  if (sections) args.push('--force-keyframes-at-cuts');
  if (cfg.cookiesFromBrowser) args.push('--cookies-from-browser', cfg.cookiesFromBrowser);
  args.push('--', url.href);
  let part = 0, lastDone = 0, clip = 0;
  await spawnTracked(job, cfg.bin.ytdlp, args, line => {
    if (sections) {
      // Each clip is a separate ffmpeg run that reports no progress (--print keeps yt-dlp quiet),
      // but TITLE is printed before each clip and FILE after it, so count those.
      if (line.startsWith('TITLE ')) { clip++; job.progress = (clip - 1) / sections.length; job.detail = `clip ${clip}/${sections.length}`; }
      else if (line.startsWith('FILE ')) job.progress = clip / sections.length;
      else if (line.startsWith('PROG ')) return false;
    }
    if (line.startsWith('PROG ')) {
      const [done, total, est, speed, eta] = line.slice(5).split(' ').map(Number);
      const tot = total || est;
      if (done < lastDone) part++;
      lastDone = done;
      if (tot) job.progress = Math.min(done / tot, 1);
      job.detail = [part ? `part ${part + 1}` : '', speed ? fmtBytes(speed) + '/s' : '', eta ? `${Math.round(eta)}s left` : ''].filter(Boolean).join(' · ');
      emitJob(job);
      return false;
    }
    if (line.startsWith('TITLE ')) { job.title = line.slice(6) + (sections ? ` · ${sections.length} clip${sections.length > 1 ? 's' : ''}` : ''); emitJob(job); return; }
    if (line.startsWith('FILE ')) { job.outputs.push(line.slice(5)); emitJob(job); }
  });
}

async function galleryDl(job, url, destAbs) {
  if (!caps.galleryDl) throw new Error('gallery-dl not installed (brew install gallery-dl)');
  const args = ['-D', destAbs, '--no-mtime'];
  if (cfg.cookiesFromBrowser) args.push('--cookies-from-browser', cfg.cookiesFromBrowser);
  args.push('--', url.href);
  job.detail = 'fetching…'; emitJob(job);
  await spawnTracked(job, cfg.bin.galleryDl, args, (line, which) => {
    if (which === 'out' && line.startsWith('/') && within(LIB, line.trim())) {
      job.outputs.push(line.trim());
      job.detail = `${job.outputs.length} file${job.outputs.length > 1 ? 's' : ''}`;
      emitJob(job);
    } else if (which === 'out' && line.startsWith('# ')) {
      job.detail = `${job.outputs.length} new, skipping existing`; emitJob(job);
    }
  });
  if (!job.outputs.length) job.detail = 'nothing new downloaded';
}

async function directDownload(job, url, destAbs) {
  const ac = new AbortController();
  Object.defineProperty(job, '_abort', { value: ac });
  const res = await fetch(url, { signal: ac.signal, redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const name = safeName(decodeURIComponent(path.basename(url.pathname)) || 'download');
  const out = await uniquePath(path.join(destAbs, name));
  const tmp = path.join(TMP_DIR, crypto.randomBytes(6).toString('hex') + path.extname(name));
  const total = +res.headers.get('content-length') || 0;
  let done = 0;
  const body = Readable.fromWeb(res.body);
  body.on('data', c => { done += c.length; if (total) { job.progress = done / total; job.detail = fmtBytes(done); emitJob(job); } });
  await pipeline(body, fs.createWriteStream(tmp));
  await moveFile(tmp, out);
  job.outputs.push(out);
}

function fmtBytes(n) { const u = ['B', 'KB', 'MB', 'GB']; let i = 0; while (n >= 1024 && i < 3) { n /= 1024; i++; } return `${n.toFixed(i ? 1 : 0)} ${u[i]}`; }

// ───────────────────────────── conversion ─────────────────────────────

function queueConvert(abs, presetKey, opts = {}) {
  if (presetKey === 'trim') return queueTrim(abs, opts);
  const P = PRESETS[presetKey];
  if (!P) throw bad('unknown preset');
  if (!hasEncoder(P.enc)) throw bad(P.enc === 'hap' ? HAP_HINT : `encoder ${P.enc} not available`);
  const trim = P.kind === 'image' ? null : parseTrim(opts);
  const title = `${path.basename(abs)}${trimLabel(trim)} → ${P.label}`;
  return createJob('encode', title, job => runConvert(job, abs, presetKey, opts),
    { preset: presetKey, src: abs, kind: 'convert', opts });
}

// Trim range in seconds from opts.start / opts.end. null means the whole clip; end null means "to the end".
function parseTrim(opts) {
  const num = v => v === '' || v == null ? null : Number(v);
  const start = num(opts.start) || 0, end = num(opts.end);
  if (!Number.isFinite(start) || start < 0 || (end != null && (!Number.isFinite(end) || end <= start))) throw bad('invalid trim range');
  return start > 0 || end != null ? { start, end } : null;
}
function fmtTime(s) { const m = Math.floor(s / 60); return `${m}:${(s - m * 60).toFixed(2).padStart(5, '0')}`; }
const trimLabel = t => t ? ` [${fmtTime(t.start)}–${t.end == null ? 'end' : fmtTime(t.end)}]` : '';
// Fit a trim to the clip's real length: null if it covers the whole clip.
function fitTrim(trim, dur) {
  if (!trim || !(dur > 0)) return trim;
  if (trim.start >= dur) throw new Error(`trim start ${fmtTime(trim.start)} is past the end (${fmtTime(dur)})`);
  if (trim.end != null && trim.end >= dur - 0.001) trim.end = null;
  return trim.start || trim.end != null ? trim : null;
}
// ffmpeg input args for a trim, and the length of the result.
// Seeking before -i restarts timestamps at 0, and is frame-accurate when re-encoding.
function trimArgs(trim, abs, dur) {
  const args = ['-hide_banner', '-y', '-progress', 'pipe:1', '-nostats'];
  if (trim && trim.start) args.push('-ss', trim.start.toFixed(3));
  args.push('-i', abs);
  if (trim && trim.end != null) args.push('-t', (trim.end - trim.start).toFixed(3));
  return { args, dur: trim ? (trim.end ?? dur) - trim.start : dur };
}

// ───────────── trim only (keep the format) ─────────────
// Codecs where every frame is a keyframe: copying the stream cuts on the exact frame, losslessly.
const INTRA_CODECS = new Set(['prores', 'hap', 'dnxhd', 'mjpeg', 'png', 'qtrle', 'rawvideo', 'v210', 'r210', 'cfhd', 'utvideo', 'huffyuv', 'ffvhuff', 'tiff', 'exr', 'notchlc', 'jpeg2000']);
function queueTrim(abs, opts = {}) {
  const trim = parseTrim(opts);
  if (!trim) throw bad('set an in or out point first');
  return createJob('encode', `${path.basename(abs)}${trimLabel(trim)} → Trim`, job => runTrim(job, abs, opts),
    { preset: 'trim', src: abs, kind: 'convert', opts });
}
// Audio is always re-encoded: a copied audio track starts at the packet before the cut (or keeps
// hidden pre-roll that TD may play). Lossless codecs stay as they are, so this is exact and lossless.
function trimAudioArgs(acodec, outExt) {
  if (/^(pcm_|flac$|alac$)/.test(acodec) && !(outExt === '.mp4' && acodec.startsWith('pcm_'))) return { args: ['-c:a', acodec], lossless: true };
  if (acodec === 'mp3' && hasEncoder('libmp3lame')) return { args: ['-c:a', 'libmp3lame', '-q:a', '0'] };
  if (['.mp4', '.m4a', '.m4v', '.mov', '.mkv', '.aac'].includes(outExt)) return { args: ['-c:a', 'aac', '-b:a', '256k'] };
  return { args: ['-c:a', 'copy'], copy: true };
}
async function runTrim(job, abs, opts) {
  const meta = await probe(abs);
  const ap = meta.audio ? await run(cfg.bin.ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', '--', abs]) : null;
  const acodec = ap && ap.ok ? ap.stdout.trim() : '';
  if (meta.kind !== 'video' && meta.kind !== 'audio') throw new Error('only video and audio clips can be trimmed');
  const trim = fitTrim(parseTrim(opts), meta.dur);
  if (!trim) throw new Error('the trim covers the whole clip');
  const ext = path.extname(abs).toLowerCase();
  const { args, dur } = trimArgs(trim, abs, meta.dur);
  let outExt = ext;
  if (meta.kind === 'audio') {
    const a = trimAudioArgs(acodec, ext);
    args.push('-map', '0:a:0', ...a.args);
    job.title += a.lossless ? ' (lossless)' : a.copy ? ' (copy)' : ' (re-encode)';
  } else if (INTRA_CODECS.has(meta.codec)) {
    args.push('-map', '0:v:0', '-c:v', 'copy');
    if (acodec) args.push('-map', '0:a:0', ...trimAudioArgs(acodec, ext).args);
    job.title += ' (copy, lossless)';
  } else {
    // Long-GOP codecs can only be cut on a keyframe without re-encoding, so re-encode in the same codec.
    // VP9 / AV1 / others become H.264. Source timing is kept as it is (VFR stays VFR).
    const hevc = meta.codec === 'hevc';
    if ((!hevc && meta.codec !== 'h264') || !['.mov', '.mp4', '.m4v', '.mkv'].includes(ext)) outExt = ext === '.mov' ? '.mov' : '.mp4';
    const venc = hevc ? (hasEncoder('hevc_videotoolbox') ? ['-c:v', 'hevc_videotoolbox', '-q:v', '70'] : ['-c:v', 'libx265', '-crf', '18'])
      : (hasEncoder('h264_videotoolbox') ? ['-c:v', 'h264_videotoolbox', '-q:v', '75'] : ['-c:v', 'libx264', '-crf', '16']);
    args.push('-map', '0:v:0', ...(acodec ? ['-map', '0:a:0'] : []), ...venc, '-tag:v', hevc ? 'hvc1' : 'avc1', '-fps_mode', 'passthrough');
    if (!hevc) args.push('-pix_fmt', 'yuv420p');
    if (acodec) args.push(...trimAudioArgs(acodec, outExt).args);
    if (outExt !== '.mkv') args.push('-movflags', '+faststart');
    job.title += ` (re-encode ${hevc ? 'H.265' : 'H.264'})`;
  }
  emitJob(job, true);
  const dir = path.dirname(abs), base = path.basename(abs, path.extname(abs));
  const out = await uniquePath(path.join(dir, `${base}_trim${outExt}`));
  args.push(out);
  try { await ffmpegWithProgress(job, cfg.bin.ffmpeg, args, dur); }
  catch (e) { await fsp.rm(out, { force: true }); throw e; }
  job.outputs.push(out);
}

function maybeAutoConvert(abs) {
  const folder = relOf(path.dirname(abs));
  const preset = cfg.autoConvert[folder === '.' ? '' : folder];
  if (!preset || !PRESETS[preset]) return;
  const k = kindOf(abs), pk = PRESETS[preset].kind;
  if (k === pk || (pk === 'audio' && k === 'video')) { try { queueConvert(abs, preset, {}); } catch {} }
}

async function runConvert(job, abs, key, opts) {
  const P = PRESETS[key];
  const st = await fsp.stat(abs);
  const meta = await probe(abs, st);
  const dir = path.dirname(abs);
  let base = path.basename(abs, path.extname(abs));
  const ext = path.extname(abs).toLowerCase();

  // stills
  if (P.kind === 'image') {
    const out = await uniquePath(path.join(dir, `${base}${P.ext}`));
    if (SIPS_EXT.has(ext) && caps.sips) {
      await spawnTracked(job, cfg.bin.sips, ['-s', 'format', P.ext === '.png' ? 'png' : 'jpeg', abs, '--out', out]);
    } else {
      await spawnTracked(job, cfg.bin.ffmpeg, ['-hide_banner', '-y', '-i', abs, '-frames:v', '1', ...(P.ext === '.jpg' ? ['-q:v', '2'] : []), out]);
    }
    job.outputs.push(out);
    return;
  }

  const bin = P.enc === 'hap' && cfg.bin.ffmpegHap ? cfg.bin.ffmpegHap : cfg.bin.ffmpeg;
  const trim = fitTrim(parseTrim(opts), meta.dur);
  const { args, dur } = trimArgs(trim, abs, meta.dur);
  if (trim) base += '_trim';

  // audio only
  if (P.kind === 'audio') {
    if (!meta.audio) throw new Error('source has no audio');
    const out = await uniquePath(path.join(dir, `${base}${P.ext}`));
    args.push('-map', '0:a:0', '-vn', '-c:a', 'pcm_s16le', out);
    await ffmpegWithProgress(job, bin, args, dur);
    job.outputs.push(out);
    return;
  }

  if (meta.kind !== 'video') throw new Error('not a video');
  const vf = [];
  if (opts.crop === 'square') vf.push("crop='min(iw,ih)':'min(iw,ih)'");
  const w = parseInt(opts.width, 10);
  if (w > 0) vf.push(`scale=${w}:-2:flags=lanczos`);
  if (P.mult > 1) vf.push(`pad=ceil(iw/${P.mult})*${P.mult}:ceil(ih/${P.mult})*${P.mult}:0:0:color=black@0`);
  // VFR sources (macOS screen recordings) report a meaningless nominal rate (often 120/1), so snap
  // their average rate to the nearest standard one instead.
  let fps = opts.fps && opts.fps !== 'source' ? String(opts.fps) : meta.vfr ? snapFps(meta.fps) : meta.rRate;
  if (!fps || parseRate(fps) <= 0 || parseRate(fps) > 240) fps = String(Math.round(meta.fps || 30));

  args.push('-map', '0:v:0');
  if (vf.length) args.push('-vf', vf.join(','));
  args.push('-fps_mode', 'cfr', '-r', fps, ...P.args);
  if (P.seq === 'png') args.push('-pix_fmt', meta.alpha ? 'rgba' : 'rgb24');

  let out;
  if (P.seq) {
    const outDir = await uniquePath(path.join(dir, `${base}_${P.seq}`));
    await fsp.mkdir(outDir);
    out = outDir;
    args.push('-an', '-f', 'image2', path.join(outDir, `${base}_%05d.${P.seq}`));
  } else {
    out = await uniquePath(path.join(dir, `${base}_${key}${P.ext}`));
    const keepAudio = meta.audio && opts.audio !== false;
    if (keepAudio) args.push('-map', '0:a:0?', ...(P.audio === 'aac' ? ['-c:a', 'aac', '-b:a', '192k'] : ['-c:a', 'pcm_s16le']));
    else args.push('-an');
    args.push(out);
  }
  try {
    await ffmpegWithProgress(job, bin, args, dur);
  } catch (e) {
    await fsp.rm(out, { recursive: true, force: true });
    throw e;
  }
  job.outputs.push(out);
}

function snapFps(f) {
  const std = [['24000/1001', 23.976], ['24', 24], ['25', 25], ['30000/1001', 29.97], ['30', 30], ['50', 50], ['60000/1001', 59.94], ['60', 60]];
  const [best, v] = std.reduce((m, c) => Math.abs(c[1] - f) < Math.abs(m[1] - f) ? c : m);
  return Math.abs(v - f) / v < 0.12 ? best : String(Math.max(1, Math.round(f)));
}

function ffmpegWithProgress(job, bin, args, dur) {
  return spawnTracked(job, bin, args, (line, which) => {
    if (which !== 'out') return;
    const m = /^out_time_us=(\d+)/.exec(line);
    if (m && dur > 0) { job.progress = Math.min(+m[1] / 1e6 / dur, 1); job.detail = `${Math.round(job.progress * 100)}%`; emitJob(job); }
    const sp = /^speed=\s*([\d.]+x)/.exec(line);
    if (sp) job.speed = sp[1];
    return false;
  });
}

// ───────────────────────────── OSC → TouchDesigner ─────────────────────────────

const udp = dgram.createSocket('udp4');
udp.on('error', () => {});
function oscStr(s) { const b = Buffer.from(String(s) + '\0', 'utf8'); return Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]); }
function oscMessage(address, args) {
  const parts = [oscStr(address), oscStr(',' + args.map(a => typeof a === 'number' ? (Number.isInteger(a) ? 'i' : 'f') : 's').join(''))];
  for (const a of args) {
    if (typeof a === 'number') { const b = Buffer.alloc(4); Number.isInteger(a) ? b.writeInt32BE(a) : b.writeFloatBE(a); parts.push(b); }
    else parts.push(oscStr(a));
  }
  return Buffer.concat(parts);
}
function sendOsc(abs, kind) {
  if (!cfg.osc.enabled) return false;
  const folder = within(LIB, abs) ? relOf(path.dirname(abs)).replace(/^\.$/, '') : '';
  udp.send(oscMessage(cfg.osc.address, [abs, folder, kind || 'manual']), cfg.osc.port, cfg.osc.host);
  return true;
}

// ───────────────────────────── library & inbox ─────────────────────────────

async function buildTree(abs = LIB, rel = '') {
  const node = { name: rel ? path.basename(rel) : 'library', rel, count: 0, children: [] };
  let ents = [];
  try { ents = await fsp.readdir(abs, { withFileTypes: true }); } catch {}
  for (const e of ents) {
    if (HIDDEN_RE.test(e.name)) continue;
    if (e.isDirectory()) node.children.push(await buildTree(path.join(abs, e.name), rel ? `${rel}/${e.name}` : e.name));
    else if (e.isFile()) node.count++;
  }
  node.children.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return node;
}

// Hotkeys 1–9: new top-level folders take the next free slot. Once all 9 are
// taken, newer folders get no key until one is assigned by hand.
function syncKeys(tree) {
  const all = new Set();
  (function walk(n) { all.add(n.rel); n.children.forEach(walk); })(tree);
  const before = JSON.stringify([cfg.pinned, cfg.keysSeen]);
  cfg.pinned = cfg.pinned.map(r => r != null && all.has(r) ? r : null);
  const seen = new Set((cfg.keysSeen || []).filter(r => all.has(r)));
  for (const { rel } of tree.children) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    const free = cfg.pinned.indexOf(null);
    if (!cfg.pinned.includes(rel) && free >= 0) cfg.pinned[free] = rel;
  }
  cfg.keysSeen = [...seen];
  if (JSON.stringify([cfg.pinned, cfg.keysSeen]) !== before) saveConfig();
  return tree;
}
const treeWithKeys = async () => syncKeys(await buildTree());

// Keep hotkeys, auto-convert and last-folder settings attached to a renamed folder.
function remapFolder(from, to) {
  const fix = r => r != null && (r === from || r.startsWith(from + '/')) ? to + r.slice(from.length) : r;
  cfg.pinned = cfg.pinned.map(fix);
  if (cfg.keysSeen) cfg.keysSeen = cfg.keysSeen.map(fix);
  cfg.autoConvert = Object.fromEntries(Object.entries(cfg.autoConvert).map(([k, v]) => [fix(k), v]));
  cfg.lastFolder = fix(cfg.lastFolder);
  saveConfig();
}

async function listFiles(rel) {
  const dir = libPath(rel);
  const ents = await fsp.readdir(dir, { withFileTypes: true });
  const files = ents.filter(e => e.isFile() && !HIDDEN_RE.test(e.name)).map(e => path.join(dir, e.name));
  return (await Promise.all(files.map(f => fileEntry(f).catch(() => null)))).filter(Boolean);
}

async function listInbox() {
  const out = [];
  for (const dir of WATCH_DIRS) {
    let names = [];
    try { names = await fsp.readdir(dir); } catch { continue; }
    for (const n of names) {
      if (!INBOX_RE.test(n)) continue;
      try { out.push(await fileEntry(path.join(dir, n))); } catch {}
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

const emitInbox = debounce(async () => broadcast({ type: 'inbox', items: await listInbox() }), 700);
let inboxWatchers = [];
function watchInbox() {
  inboxWatchers.forEach(w => w.close());
  inboxWatchers = [];
  for (const dir of WATCH_DIRS) {
    try { inboxWatchers.push(fs.watch(dir, (_e, name) => { if (name && INBOX_RE.test(name)) emitInbox(); })); }
    catch (e) { console.warn(`can't watch ${dir}: ${e.message}`); }
  }
}

const changedDirs = new Set();
const emitFs = debounce(() => { broadcast({ type: 'fs', dirs: [...changedDirs] }); changedDirs.clear(); }, 300);
let libWatcher = null;
function openLibrary() {
  // Flush the outgoing library's caches before switching.
  if (INDEX_FILE) { try { fs.writeFileSync(INDEX_FILE, JSON.stringify(sourceIndex, null, 1)); fs.writeFileSync(META_FILE, JSON.stringify(metaCache)); } catch {} }
  LIB = path.resolve(APP_DIR, expandHome(cfg.libraryRoot));
  META_DIR = path.join(LIB, '.clipdash');
  THUMB_DIR = path.join(META_DIR, 'thumbs');
  PROXY_DIR = path.join(META_DIR, 'proxies');
  TMP_DIR = path.join(META_DIR, 'tmp');
  for (const d of [LIB, THUMB_DIR, PROXY_DIR, TMP_DIR]) fs.mkdirSync(d, { recursive: true });
  META_FILE = path.join(META_DIR, 'meta.json');
  INDEX_FILE = path.join(META_DIR, 'index.json');
  metaCache = {}; try { metaCache = JSON.parse(fs.readFileSync(META_FILE, 'utf8')); } catch {}
  sourceIndex = {}; try { sourceIndex = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')); } catch {}
  if (libWatcher) libWatcher.close();
  libWatcher = fs.watch(LIB, { recursive: true }, (_e, name) => {
    if (!name || name.startsWith('.clipdash') || HIDDEN_RE.test(path.basename(name))) return;
    const d = path.dirname(name);
    changedDirs.add(d === '.' ? '' : d.split(path.sep).join('/'));
    emitFs();
  });
}
openLibrary();
watchInbox();

// ── changing paths from Settings ──
const tildify = abs => abs === os.homedir() || abs.startsWith(os.homedir() + path.sep) ? '~' + abs.slice(os.homedir().length) : abs;
function resolveUserDir(p) {
  const s = String(p || '').trim();
  if (!s) throw bad('enter a folder path');
  const abs = path.resolve(expandHome(s));
  if (!path.isAbsolute(expandHome(s))) throw bad(`use a full path, like ~/Desktop/clips (got "${s}")`);
  return abs;
}
const isDir = async p => { try { return (await fsp.stat(p)).isDirectory(); } catch { return false; } };
// Hotkeys, auto-convert and last folder are relative paths, so each library keeps its own.
const PER_LIBRARY = ['pinned', 'keysSeen', 'autoConvert', 'lastFolder'];
const libDefaults = () => ({ pinned: Array(9).fill(null), keysSeen: null, autoConvert: {}, lastFolder: '' });

async function setLibrary(input) {
  const abs = resolveUserDir(input);
  if (abs === LIB) return false;
  if (abs === path.parse(abs).root || abs === os.homedir()) throw bad('pick a dedicated folder for the library, not the disk root or your home folder');
  if ([...jobs.values()].some(j => ['queued', 'running'].includes(j.status))) throw bad('wait for running jobs to finish before switching libraries');
  if (WATCH_DIRS.some(d => within(abs, d))) throw bad("an inbox folder can't be inside the library");
  if (!(await isDir(path.dirname(abs)))) throw bad(`${path.dirname(abs)} doesn't exist`);
  if (await exists(abs) && !(await isDir(abs))) throw bad(`${abs} is a file, not a folder`);
  cfg.libraries = cfg.libraries || {};
  cfg.libraries[LIB] = Object.fromEntries(PER_LIBRARY.map(k => [k, cfg[k]]));
  Object.assign(cfg, libDefaults(), cfg.libraries[abs]);
  delete cfg.libraries[abs];
  cfg.libraryRoot = tildify(abs);
  openLibrary();
  saveConfig();
  return true;
}

async function setWatchDirs(list) {
  if (!Array.isArray(list)) throw bad('watchDirs must be a list');
  const dirs = [...new Set(list.map(String).map(s => s.trim()).filter(Boolean).map(resolveUserDir))].slice(0, 10);
  for (const d of dirs) {
    if (!(await isDir(d))) throw bad(`inbox folder ${d} doesn't exist`);
    if (within(LIB, d)) throw bad(`inbox folder ${d} is inside the library`);
  }
  if (dirs.join('\n') === WATCH_DIRS.join('\n')) return false;
  WATCH_DIRS = dirs;
  cfg.watchDirs = dirs.map(tildify);
  watchInbox();
  saveConfig();
  return true;
}

async function moveInto(abs, destRel) {
  const destDir = libPath(destRel);
  await fsp.mkdir(destDir, { recursive: true });
  if (path.dirname(abs) === destDir) return abs;
  const target = await uniquePath(path.join(destDir, path.basename(abs)));
  await moveFile(abs, target);
  rekey(abs, target);
  return target;
}
function rekey(from, to) {
  if (sourceIndex[from]) { sourceIndex[to] = sourceIndex[from]; delete sourceIndex[from]; saveIndex(); }
  if (metaCache[from]) { metaCache[to] = metaCache[from]; delete metaCache[from]; saveMeta(); }
}

// ───────────────────────────── HTTP ─────────────────────────────

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/webm',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.aiff': 'audio/aiff', '.aif': 'audio/aiff',
};

function sendJson(res, obj, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function sendFile(req, res, abs, { cache = false } = {}) {
  const st = await fsp.stat(abs);
  const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache ? 'private, max-age=86400' : 'no-cache' };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && st.size > 0) {
    let start = range[1] ? +range[1] : st.size - +range[2];
    let end = range[1] && range[2] ? +range[2] : st.size - 1;
    if (!range[1]) end = st.size - 1;
    if (start < 0) start = 0;
    if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    end = Math.min(end, st.size - 1);
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return pipeline(fs.createReadStream(abs, { start, end }), res).catch(() => {});
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  return pipeline(fs.createReadStream(abs), res).catch(() => {});
}

async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 1 << 20) throw bad('body too large'); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw bad('invalid JSON'); }
}

const ALLOWED_HOSTS = new Set([`127.0.0.1:${cfg.port}`, `localhost:${cfg.port}`]);
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].map(h => `http://${h}`));

function bookmarklet() {
  return `javascript:(()=>{window.open('http://127.0.0.1:${cfg.port}/add?t=${cfg.token}&u='+encodeURIComponent(location.href),'clipdash','width=380,height=170')})()`;
}

function capsPublic() { return { ytdlp: caps.ytdlp, galleryDl: caps.galleryDl, ffmpeg: caps.ffmpeg, hap: hasEncoder('hap'), sips: caps.sips }; }
function publicConfig() {
  return { osc: cfg.osc, cookiesFromBrowser: cfg.cookiesFromBrowser, pinned: cfg.pinned, autoConvert: cfg.autoConvert, lastFolder: cfg.lastFolder, libraryRoot: LIB, watchDirs: WATCH_DIRS, home: os.homedir() };
}

async function state() {
  return {
    tree: await treeWithKeys(), inbox: await listInbox(), jobs: [...jobs.values()].map(jobPublic),
    presets: presetList(),
    caps: capsPublic(),
    config: publicConfig(),
    bookmarklet: bookmarklet(),
  };
}

const routes = {
  'GET /api/state': async () => state(),
  'GET /api/files': async (q) => ({ dir: q.get('dir') || '', files: await listFiles(q.get('dir') || '') }),
  'GET /api/tree': async () => ({ tree: await treeWithKeys(), pinned: cfg.pinned }),
  'GET /api/inbox': async () => listInbox(),
  'GET /api/job-log': async (q) => { const j = jobs.get(+q.get('id')); if (!j) throw new HttpError(404, 'no job'); return { log: j.log }; },

  'POST /api/video-info': async (_q, b) => videoInfo(b.url),
  'POST /api/download': async (_q, b) => {
    const urls = (Array.isArray(b.urls) ? b.urls : [b.url]).map(String).map(s => s.trim()).filter(Boolean);
    if (!urls.length) throw bad('no URL');
    if (b.sections != null && urls.length !== 1) throw bad('clips need exactly one link');
    const dest = b.dest || '';
    if (dest !== cfg.lastFolder) { cfg.lastFolder = dest; saveConfig(); }
    return { jobs: urls.map(u => queueDownload(u, dest, b).id) };
  },
  'POST /api/convert': async (_q, b) => {
    const refs = b.refs || [];
    return { jobs: refs.map(r => queueConvert(refToAbs(r), b.preset, b.opts || {}).id) };
  },
  'POST /api/move': async (_q, b) => {
    const moved = [];
    for (const r of b.refs || []) {
      const out = await moveInto(refToAbs(r), b.dest || '');
      moved.push(absToRef(out));
      if (b.convert !== false) maybeAutoConvert(out);
    }
    emitInbox();
    return { moved };
  },
  'POST /api/rename': async (_q, b) => {
    const abs = refToAbs(b.ref);
    const target = path.join(path.dirname(abs), safeName(b.name));
    if (target === abs) return { ref: b.ref };
    if (await exists(target)) throw bad('a file with that name exists');
    const isDir = (await fsp.stat(abs)).isDirectory();
    await fsp.rename(abs, target); rekey(abs, target); emitInbox();
    if (isDir && within(LIB, target)) remapFolder(relOf(abs), relOf(target));
    return { ref: absToRef(target) };
  },
  'POST /api/mkdir': async (_q, b) => {
    const rel = String(b.rel || '').split('/').map(s => safeName(s)).join('/');
    await fsp.mkdir(libPath(rel), { recursive: true });
    return { rel };
  },
  'POST /api/trash': async (_q, b) => {
    const trash = path.join(os.homedir(), '.Trash');
    for (const r of b.refs || []) {
      const abs = refToAbs(r);
      if (abs === LIB) throw bad('refusing to trash the library root');
      await moveFile(abs, await uniquePath(path.join(trash, path.basename(abs))));
      delete sourceIndex[abs];
    }
    saveIndex(); emitInbox();
    return { ok: true };
  },
  'POST /api/trash-folder': async (_q, b) => {
    const abs = libPath(b.rel);
    if (abs === LIB) throw bad('refusing to trash the library root');
    await moveFile(abs, await uniquePath(path.join(os.homedir(), '.Trash', path.basename(abs))));
    return { ok: true };
  },
  'POST /api/reveal': async (_q, b) => { await run('open', ['-R', refToAbs(b.ref)]); return { ok: true }; },
  'POST /api/open': async (_q, b) => { await run('open', [refToAbs(b.ref)]); return { ok: true }; },
  'POST /api/reveal-folder': async (_q, b) => { await run('open', [libPath(b.rel || '')]); return { ok: true }; },
  'POST /api/td': async (_q, b) => {
    if (!cfg.osc.enabled) throw bad('OSC is disabled in settings');
    const paths = b.refs ? b.refs.map(refToAbs) : [libPath(b.rel || '')];
    for (const p of paths) sendOsc(p, 'manual');
    return { sent: paths.length };
  },
  'POST /api/cancel': async (_q, b) => { const j = jobs.get(+b.id); if (j) cancelJob(j); return { ok: true }; },
  'POST /api/retry': async (_q, b) => {
    const j = jobs.get(+b.id);
    if (!j) throw new HttpError(404, 'no job');
    const nj = j.lane === 'download' ? queueDownload(j.url, j.dest, j.opts || {}) : queueConvert(j.src, j.preset, j.opts || {});
    jobs.delete(j.id); broadcast({ type: 'jobgone', id: j.id });
    return { id: nj.id };
  },
  'POST /api/clear-jobs': async () => {
    for (const j of [...jobs.values()]) if (!['queued', 'running'].includes(j.status)) { jobs.delete(j.id); broadcast({ type: 'jobgone', id: j.id }); }
    return { ok: true };
  },
  'POST /api/config': async (_q, b) => {
    if (b.osc) {
      const o = b.osc;
      cfg.osc = { enabled: !!o.enabled, host: String(o.host || '127.0.0.1'), port: Math.max(1, Math.min(65535, +o.port || 7000)), address: String(o.address || '/clipdash/new').startsWith('/') ? String(o.address) : '/clipdash/new' };
    }
    if ('cookiesFromBrowser' in b) {
      const v = String(b.cookiesFromBrowser || '');
      if (v && !/^(chrome|chromium|brave|edge|firefox|opera|safari|vivaldi|whale)(:[\w .-]+)?$/.test(v)) throw bad('unknown browser');
      cfg.cookiesFromBrowser = v;
    }
    if (b.assignKey) {
      const { rel, key } = b.assignKey;
      libPath(String(rel));
      cfg.pinned = cfg.pinned.map(r => r === rel ? null : r);
      if (key) { if (!(key >= 1 && key <= 9)) throw bad('key must be 1–9'); cfg.pinned[key - 1] = String(rel); }
    }
    let moved = false;
    if ('libraryRoot' in b) moved = (await setLibrary(b.libraryRoot)) || moved;
    if ('watchDirs' in b) moved = (await setWatchDirs(b.watchDirs)) || moved;
    if (moved) broadcast({ type: 'library' });
    if (typeof b.lastFolder === 'string') { libPath(b.lastFolder); cfg.lastFolder = b.lastFolder; }
    if (b.autoConvert && typeof b.autoConvert === 'object') {
      for (const [k, v] of Object.entries(b.autoConvert)) { if (!v) delete cfg.autoConvert[k]; else if (PRESETS[v]) cfg.autoConvert[k] = v; }
    }
    saveConfig();
    return publicConfig();
  },
  // Native macOS folder picker. Paths go in as arguments, never into the script text.
  'POST /api/pick-folder': async (_q, b) => {
    let start = os.homedir();
    try { const s = resolveUserDir(b.start); if (await isDir(s)) start = s; } catch {}
    const r = await run('osascript', ['-e', 'on run argv', '-e', 'activate',
      '-e', 'return POSIX path of (choose folder with prompt (item 1 of argv) default location (POSIX file (item 2 of argv)))',
      '-e', 'end run', String(b.prompt || 'Choose a folder'), start], { timeout: 10 * 60000 });
    if (!r.ok) return { path: null };
    return { path: tildify(path.resolve(r.stdout.trim())) };
  },
  'POST /api/osc-test': async () => { cfg.osc.enabled ? sendOsc(LIB + '/test.mov', 'test') : null; return { ok: cfg.osc.enabled }; },
  'POST /api/recheck': async () => { await detectCaps(); return { presets: presetList(), caps: capsPublic() }; },
  'POST /api/update-ytdlp': async () => {
    const j = createJob('download', 'Update yt-dlp', async job => {
      const viaBrew = (await run('brew', ['list', 'yt-dlp'])).ok;
      await spawnTracked(job, viaBrew ? 'brew' : cfg.bin.ytdlp, viaBrew ? ['upgrade', 'yt-dlp'] : ['-U']).catch(e => {
        if (!/already installed|up to date/i.test(job.log.join('\n'))) throw e;
      });
      await detectCaps(); job.detail = caps.ytdlp || '';
    }, { kind: 'update' });
    return { id: j.id };
  },
};

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'x'}`);
  const pathname = decodeURIComponent(url.pathname);

  // Only answer to our own host name (blocks DNS rebinding) and never to cross-site requests.
  if (!ALLOWED_HOSTS.has(req.headers.host)) throw new HttpError(403, 'forbidden host');
  const site = req.headers['sec-fetch-site'];
  const origin = req.headers.origin;

  // Bookmarklet endpoint — cross-site by design, protected by the token.
  if (pathname === '/add') {
    if (url.searchParams.get('t') !== cfg.token) throw new HttpError(403, 'bad token');
    let msg, ok = true;
    try { queueDownload(url.searchParams.get('u'), cfg.lastFolder); msg = `Queued → /${cfg.lastFolder || ''}`; }
    catch (e) { ok = false; msg = e.message; }
    res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(`<!doctype html><meta charset=utf-8><title>Clip Collector</title><body style="margin:0;display:grid;place-items:center;height:100vh;background:#0f1012;color:${ok ? '#e8e6e1' : '#ff7a6b'};font:600 15px -apple-system,system-ui">${ok ? '✓ ' : '✕ '}${msg.replace(/[<>&]/g, '')}<script>setTimeout(()=>window.close(),${ok ? 1100 : 4000})</script>`);
  }

  if (site === 'cross-site' || (origin && !ALLOWED_ORIGINS.has(origin))) throw new HttpError(403, 'cross-site request blocked');

  if (pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(': hi\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (pathname === '/api/upload' && req.method === 'POST') {
    const dir = libPath(url.searchParams.get('dir') || '');
    const out = await uniquePath(path.join(dir, safeName(url.searchParams.get('name'))));
    const tmp = path.join(TMP_DIR, crypto.randomBytes(6).toString('hex'));
    await pipeline(req, fs.createWriteStream(tmp));
    await moveFile(tmp, out);
    maybeAutoConvert(out);
    return sendJson(res, { ref: absToRef(out) });
  }

  const route = routes[`${req.method} ${pathname}`];
  if (route) {
    const body = req.method === 'POST' ? await readJson(req) : {};
    return sendJson(res, await route(url.searchParams, body));
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (pathname === '/media') return sendFile(req, res, refToAbs(url.searchParams.get('ref')));
    if (pathname === '/thumb') return sendFile(req, res, await getThumb(refToAbs(url.searchParams.get('ref'))), { cache: true });
    if (pathname === '/proxy') return sendFile(req, res, await getProxy(refToAbs(url.searchParams.get('ref'))), { cache: true });
    const file = path.resolve(PUBLIC_DIR, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (within(PUBLIC_DIR, file) && await exists(file)) return sendFile(req, res, file);
  }
  throw new HttpError(404, 'not found');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    const status = e.status || (e.code === 'ENOENT' ? 404 : 500);
    if (status === 500) console.error(e);
    if (!res.headersSent) sendJson(res, { error: e.message }, status);
    else res.end();
  });
});

detectCaps().then(() => {
  server.listen(cfg.port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${cfg.port}`;
    console.log(`\n  Online Clip Collector → ${url}`);
    console.log(`  library   ${LIB}`);
    console.log(`  inbox     ${WATCH_DIRS.join(', ')}`);
    console.log(`  yt-dlp    ${caps.ytdlp || 'MISSING'}`);
    console.log(`  gallery-dl ${caps.galleryDl || 'missing (brew install gallery-dl) — Pinterest boards/images disabled'}`);
    console.log(`  HAP       ${hasEncoder('hap') ? 'available' : 'unavailable — ffmpeg has no HAP encoder (see README)'}`);
    console.log(`  OSC → TD  ${cfg.osc.enabled ? `${cfg.osc.host}:${cfg.osc.port} ${cfg.osc.address}` : 'off'}\n`);
    if (!NO_OPEN) run('open', [url]);
  });
});
server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${cfg.port} is in use — is the collector already running? (change "port" in config.json)` : e.message);
  process.exit(1);
});
process.on('SIGINT', () => {
  for (const j of jobs.values()) if (j._proc) { try { process.kill(-j._proc.pid, 'SIGTERM'); } catch {} }
  process.exit(0);
});
