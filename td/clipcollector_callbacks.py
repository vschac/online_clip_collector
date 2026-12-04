# Clip Collector → TouchDesigner
# OSC In DAT callback. osc_in listens on this COMP's Port parameter (default 7000), which must
# match Settings → OSC in the dashboard.
# Every finished download/conversion, or pressing T in the dashboard, sends:
#   /clipdash/new  <absolute path>  <folder relative to library>  <kind>
# kind is "download", "manual", "test", or the preset key ("hap", "prores_hq", "png_seq", …).
#
# Each new clip gets its own Movie File In TOP one level up, next to this COMP, so you can
# move it and wire it into your network. Spawned TOPs carry the tag below; sending a clip
# that already has one reuses it (your own Movie File In TOPs are never touched).

import os
import re

BIN = 'clip_bin'         # Table DAT log: path folder kind time top
TAG = 'clipcollector'    # tag on spawned TOPs, used to find them again
LOAD_KINDS = None        # e.g. {'hap', 'hap_alpha', 'manual'} to only spawn those; None = spawn everything
GAP = -200               # first spawned TOP sits this far below this COMP
DY = -100                # each further TOP stacks this far below the previous one

def _resolve(path):
	if os.path.isdir(path):
		# image sequence folder: point Movie File In at the first frame
		frames = sorted(f for f in os.listdir(path) if not f.startswith('.'))
		return os.path.join(path, frames[0]) if frames else None
	return path if os.path.isfile(path) else None

def _movieFor(comp, file):
	dest = comp.parent()
	spawned = dest.findChildren(type=moviefileinTOP, tags=[TAG], depth=1)
	for m in spawned:
		if m.par.file.eval() == file:
			return m
	stem = os.path.splitext(os.path.basename(file.rstrip('/')))[0]
	name = 'clip_' + (re.sub('_+', '_', tdu.legalName(stem)).strip('_')[:32].rstrip('_') or 'untitled')
	m = dest.create(moviefileinTOP, name)
	m.tags.add(TAG)
	m.par.file = file
	m.viewer = True
	i = len(spawned)
	m.nodeX = comp.nodeX
	m.nodeY = comp.nodeY + GAP + i * DY
	return m

def onReceiveOSC(dat, rowIndex, message, byteData, timeStamp, address, args, peer):
	if not address.startswith('/clipdash') or not args:
		return
	path, folder, kind = (list(args) + ['', '', ''])[:3]
	if kind == 'test':
		debug('Clip Collector: OSC test received')
		return
	# This callback runs while osc_in is cooking, so every op it touches would be recorded as a
	# dependency of osc_in (the gray lines into clip_collector). Defer the work by one frame so
	# it runs outside the cook and leaves no dependencies behind.
	run(_handle, me.parent(), path, folder, kind, delayFrames=1, fromOP=me)
	return

def _handle(comp, path, folder, kind):
	file = _resolve(path)
	movie = None
	if file and not (LOAD_KINDS and kind not in LOAD_KINDS):
		movie = _movieFor(comp, file)

	table = comp.op(BIN)
	if table is not None:
		if table.numRows == 0:
			table.appendRow(['path', 'folder', 'kind', 'time', 'top'])
		table.appendRow([path, folder, kind, absTime.seconds, movie.name if movie else ''])
	return
