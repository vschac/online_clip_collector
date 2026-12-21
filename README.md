# Clip Collector

Human note: I made this tool to put a front end on the cli tools I've been using to gather clips to use in Touch Designer. Its meant to be a simple local app, 100% vibe coded. However since I'm not writing any of the code and this isn't going anywhere, no need to use any fancy frameworks. I think this is how vibe coded software should be; simple, local, no security boundaries, and built for something you need. 

A local dashboard for gathering clips for TouchDesigner. Download from YouTube and Pinterest, collect screen recordings, file them into folders and convert them to TD-friendly formats, all from one page.

No build step and no npm dependencies. `server.js` uses only Node built-ins and runs the CLI tools you already have: `yt-dlp`, `ffmpeg`/`ffprobe`, `gallery-dl` (optional) and macOS `sips`.

## Start

```bash
node server.js
```

It opens `http://127.0.0.1:7777` in your browser. Add `--no-open` to skip that.

## Requirements

| Tool | For | Install |
|---|---|---|
| Node 18+ | the server | — |
| yt-dlp | YouTube, Pinterest video pins, most video sites | `brew install yt-dlp` |
| ffmpeg / ffprobe | metadata, thumbnails, conversion | `brew install ffmpeg` |
| gallery-dl | Pinterest boards and image pins *(optional)* | `brew install gallery-dl` |
| ffmpeg-full | **HAP** encoding *(optional)* | `brew install ffmpeg-full` |

Homebrew's regular `ffmpeg` can play HAP but can't encode it, because it is built without Snappy. `ffmpeg-full` is keg-only, so it installs next to your normal ffmpeg without replacing it, and Clip Collector finds it automatically at `/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg`. The tool chips in the top bar show what's missing.

## How it works

- **Get clips**
  - Paste a link into the top bar, or press ⌘V anywhere on the page. It downloads into the folder you're looking at.
  - Pick *1080p H.264* for a TD-friendly download, *Video only*, or *Audio → WAV*.
  - **MP3** (or **⇧Enter** in the link box): download just the audio as an MP3, whatever the quality menu says.
  - Pinterest boards automatically go through gallery-dl.
  - **Clips…** (or **⌥Enter** in the link box): download only some short pieces of a long video, like 10 clips of 10 seconds from a 4-hour compilation. Choose how many and how long, and spread them evenly, at random, or one per chapter, skipping the first and last few percent. Edit the times, add or remove clips, then download. Only those parts are fetched. Each clip is cut on the exact frame (re-encoded) and named after its start time, by default into a folder named after the video.
- **Browser button**: Settings → drag **＋ Clip Collector** to your bookmarks bar. Click it on any YouTube or Pinterest page to send that page to the folder you last had open.
- **Inbox**: new `Screen Recording …` and `Screenshot …` files on your Desktop show up on the right. Click *File here*, or *File + convert*, or drag them onto a folder.
- **Sort**
  - Drag clips onto folders in the sidebar.
  - Your first 9 top-level folders get hotkeys 1–9 automatically, shown as a keycap left of the folder name. Press the key to open that folder, or select clips first to move them there. Once all 9 are taken, newer folders get no key until you assign one from the folder's ⋯ menu.
  - Dropping files from Finder copies them in.
- **Convert**: select clips and press **C**.
  - Every video preset forces a constant frame rate, because macOS screen recordings are VFR and stutter in TD. HAP output is padded to a multiple of 4.
  - Outputs are written next to the source as `name_preset.ext`. Originals are never touched.
- **Trim**: in a video's preview (**Space**), press **I** and **O** to set the in and out points, or drag the handles under the video. **,** and **.** step one frame. Then:
  - *Trim* (**⇧T**) keeps the format and writes `name_trim.ext`. ProRes, HAP and other codecs that store every frame whole are copied, so the cut is lossless and instant. H.264 and H.265 are re-encoded in the same codec so the cut lands on the exact frame; VP9 and AV1 become H.264.
  - *Trim & convert…* cuts and converts in one step, writing `name_trim_preset.ext`. You can also type the start and end in the Convert dialog for a single clip.
- **Auto-convert**: in a folder's ⋯ menu, choose a preset. Anything downloaded or filed into that folder converts on arrival. For example, a `hap/` folder can turn everything into HAP.
- **Send to TD**: press **T**, or let finished jobs push automatically over OSC. See [td/README.md](td/README.md).
- **Delete**: moves files to the macOS Trash. Nothing is hard-deleted.

Keyboard shortcuts are listed in Settings (**,**). For what the terms mean (codecs, VFR, alpha, presets and so on), open the glossary with the **?** button or key. Its text lives in `public/glossary.js`.

## Files

```
server.js        HTTP server, job queue, SSE progress, yt-dlp / gallery-dl / ffmpeg runners, OSC sender
public/          index.html, app.js, style.css, glossary.js — the whole UI
td/              TouchDesigner component (clip_collector.tox) and its callback source
config.json      created on first run (library root, port, OSC target, tool paths, bookmarklet token)
```

The library lives at `~/Desktop/TD/clips` by default. You can change it, and the folders the Inbox watches, in Settings (**,**). Changes apply without a restart, and each library keeps its own hotkeys and auto-convert folders. Caches for thumbnails, preview proxies and the source-URL index are kept in `<library>/.clipdash/`.

## Security

- The server listens on `127.0.0.1` only.
- It rejects requests whose `Host` isn't its own, which blocks DNS rebinding. It also rejects any cross-site request.
- The one cross-site route, `/add`, is the bookmarklet, and it needs the random token stored in `config.json`.
- Tools are always spawned with argument arrays, never through a shell. Every path is checked to stay inside the library or the watched inbox folders.
