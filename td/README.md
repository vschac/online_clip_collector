# TouchDesigner hookup

Clip Collector sends an OSC message over UDP when a download or conversion finishes, or when you press **T** (Send to TD) in the dashboard:

```
/clipdash/new   <absolute path>   <folder>   <kind>
```

`kind` is `download`, `manual`, `test`, or the preset key (`hap`, `hap_alpha`, `prores_hq`, `png_seq`, …). Host, port and address are set in the dashboard's Settings (default `127.0.0.1:7000`, `/clipdash/new`).

## Setup (about one minute)

1. Add an **OSC In DAT**. Set **Network Port** to `7000`.
2. Add a **Movie File In TOP** named `moviefilein1`, and a **Table DAT** named `clip_bin` (optional; it becomes a running list of every clip sent over).
3. Open the OSC In DAT's **Callbacks DAT** and replace its contents with [`clipcollector_callbacks.py`](clipcollector_callbacks.py).
4. In the dashboard, open Settings and click **Send test**. The textport should print `Clip Collector: OSC test received`.

Edit the three constants at the top of the callback to change which TOP loads clips, which table logs them, or to only auto-load certain presets (for example only HAP outputs).

## Which format to pick

| Preset | Use it for |
|---|---|
| HAP / HAP Alpha / HAP Q | Default for playback. Decoded on the GPU, so scrubbing, reverse and many layers stay smooth. 8-bit, so soft gradients can band. |
| ProRes 422 HQ / 4444 | Editing, mastering, high-quality alpha. Heavier on the CPU in TD. |
| H.264 / H.265 | Small archive or sharing copies. Scrubs poorly in TD. |
| PNG / JPG / EXR sequence | Frame-exact work; PNG keeps alpha, EXR is float. |
| Audio → WAV | Audio File In CHOP. |

NotchLC plays well in TD but ffmpeg can't encode it; render it from TD with a Movie File Out TOP if you need it.
