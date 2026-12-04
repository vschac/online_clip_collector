# TouchDesigner hookup

Clip Collector sends an OSC message over UDP when a download or conversion finishes, or when you press **T** (Send to TD) in the dashboard:

```
/clipdash/new   <absolute path>   <folder>   <kind>
```

`kind` is `download`, `manual`, `test`, or the preset key (`hap`, `hap_alpha`, `prores_hq`, `png_seq`, …). Host, port and address are set in the dashboard's Settings (default `127.0.0.1:7000`, `/clipdash/new`).

## Setup

1. Drag [`clip_collector.tox`](clip_collector.tox) into the network where you want clips to appear.
2. Check the component's **Port** parameter (on its **Clip Collector** page) matches the port in the dashboard's Settings → OSC. The default is `7000`. Only one OSC In can listen on a port, so turn off any other OSC In on the same port.
3. In the dashboard, open Settings and click **Send test**. The textport should print `Clip Collector: OSC test received`.

## What it does

- Each clip you send gets its own **Movie File In TOP**, created next to the component (in the same network, not inside it), so you can move it and wire it into your network. New TOPs stack in a column below the component.
- Spawned TOPs are tagged `clipcollector`. Sending a clip that already has a tagged TOP reuses it, and Movie File In TOPs you made yourself are never touched.
- Every send is logged in the `clip_bin` table inside the component (path, folder, kind, time, top).
- **Reset Log** on the **Clip Collector** page clears `clip_bin` and the OSC In message list. Spawned TOPs stay.

The callback does its work one frame after the message arrives, so it runs outside the OSC In's cook and doesn't leave reference lines from your nodes to the component.

Edit the constants at the top of `osc_in_callbacks` to change the spacing (`GAP`, `DY`), or to only spawn TOPs for certain kinds with `LOAD_KINDS` (for example only HAP outputs).

## Files

- `clip_collector.tox`: the component. Re-export it from TD (right-click → Save Component .tox) after changing it.
- `clipcollector_callbacks.py`: a readable copy of `osc_in_callbacks`, so changes show up in diffs. Keep it in sync with the `.tox`.

## Which format to pick

| Preset | Use it for |
|---|---|
| HAP / HAP Alpha / HAP Q | Default for playback. Decoded on the GPU, so scrubbing, reverse and many layers stay smooth. 8-bit, so soft gradients can band. |
| ProRes 422 HQ / 4444 | Editing, mastering, high-quality alpha. Heavier on the CPU in TD. |
| H.264 / H.265 | Small archive or sharing copies. Scrubs poorly in TD. |
| PNG / JPG / EXR sequence | Frame-exact work; PNG keeps alpha, EXR is float. |
| Audio → WAV | Audio File In CHOP. |

NotchLC plays well in TD but ffmpeg can't encode it; render it from TD with a Movie File Out TOP if you need it.
