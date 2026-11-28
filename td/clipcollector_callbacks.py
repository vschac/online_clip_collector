# Clip Collector → TouchDesigner
# Paste into the callbacks DAT of an OSC In DAT (Network Port 7000, same as Settings → OSC).
# Every finished download/conversion, or pressing T in the dashboard, sends:
#   /clipdash/new  <absolute path>  <folder relative to library>  <kind>
# kind is "download", "manual", "test", or the preset key ("hap", "prores_hq", "png_seq", …).

import os

MOVIE = 'moviefilein1'   # Movie File In TOP to load new clips into (set to None to skip)
BIN = 'clip_bin'         # Table DAT used as a running clip bin (created columns: path folder kind time)
LOAD_KINDS = None        # e.g. {'hap', 'hap_alpha', 'manual'} to only auto-load those; None = load everything

def onReceiveOSC(dat, rowIndex, message, byteData, timeStamp, address, args, peer):
	if not address.startswith('/clipdash') or not args:
		return
	path, folder, kind = (list(args) + ['', '', ''])[:3]
	if kind == 'test':
		debug('Clip Collector: OSC test received')
		return

	table = op(BIN)
	if table is not None:
		if table.numRows == 0:
			table.appendRow(['path', 'folder', 'kind', 'time'])
		table.appendRow([path, folder, kind, absTime.seconds])

	movie = op(MOVIE) if MOVIE else None
	if movie is None or (LOAD_KINDS and kind not in LOAD_KINDS):
		return
	if os.path.isdir(path):
		# image sequence folder: point Movie File In at the first frame's pattern
		frames = sorted(f for f in os.listdir(path) if not f.startswith('.'))
		if frames:
			movie.par.file = os.path.join(path, frames[0])
	elif os.path.isfile(path):
		movie.par.file = path
	return
