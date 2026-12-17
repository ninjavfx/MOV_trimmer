# MOV Trimmer

MOV Trimmer is a local browser app for extracting frame-accurate clips on macOS and Linux. It uses Python 3.10+ and FFmpeg 5.1+ with `ffprobe` and the `libx264` encoder. Install FFmpeg with `brew install ffmpeg` on macOS or, for example, `sudo apt install ffmpeg` on Debian or Ubuntu. The app has no Python package dependencies.

```sh
python3 app.py
```

Open <http://127.0.0.1:8765> in a browser. To set the output root, run `python3 app.py --output-dir "$HOME/Movies/Trims"`. By default the app writes to `exports/` in the current directory. Use `--port` to change the port.

## Trim a clip

1. Open or drop a movie. You can enter a draft frame range, timecode range, or duration while the app copies and indexes the movie. The app shows how many frames it has indexed and resolves the draft when indexing finishes. You can then step through exact frames while it builds the playback preview.
2. Scrub or step to a frame and click **Mark In** or **Mark Out**, or type the endpoints in **Frames** or **Timecode**. Timecode starts at **00:00:00** and has two formats. Elapsed **HH:MM:SS** accepts optional milliseconds and snaps to the nearest decoded frame. **MM:SS:FF** counts source frames at the nominal source rate. The first frame is **0** and both endpoints are included. Changing **Duration in source frames** keeps In fixed and moves Out. The arrow keys step one frame at a time, **I** and **O** mark endpoints, and **Space** toggles playback.
3. Set a target frame rate if needed, such as **24** or **24000/1001**. FPS conversion happens after source-frame selection and drops or duplicates frames to keep approximately the same duration. Leave FPS blank to retain source timing, including variable frame spacing. Enter both resize dimensions to change resolution.
4. Enable **Use Minimax lengths** to force 24 FPS. Enter a target output frame count or use **−17** and **+17** to step between valid lengths. Leave the target blank to round the selected trim. The app rounds to the nearest `17k + 5` frames, starting at 5 frames, with ties rounded up. The export keeps In fixed and adjusts the tail, repeating the final frame and padding audio with silence if it needs to extend past the source.
5. Enter an optional output folder and name, then activate **Export clip**. Relative folder paths start in the default output folder. Every export goes into an FPS subfolder such as `24fps`, `24000-1001fps`, or `source-fps`. Leave the name blank to use the source name and selected range, such as `movie_f60-119.mkv`. **Lossless · FFV1 / MKV** preserves decoded video quality for supported input pixel formats when no resize or frame conversion is applied and writes trimmed audio as PCM. **High quality · H.264 / MP4** uses H.264 at CRF 16 and AAC for wider playback compatibility.

The server listens on loopback. Input copies and playback proxies are stored in a temporary directory and removed when the app exits normally. Large movies may take time to index and need additional local disk space.

## Local verification

Run `python3 -m py_compile app.py media.py` to check Python syntax. If Node.js is available, run `node --check web/app.js` to check the browser script. For a smoke test, open a 60 FPS test clip, select 60 frames, export at 24 FPS, and use `ffprobe -v error -select_streams v:0 -count_frames -show_entries stream=nb_read_frames output.mkv` to confirm that the exported video contains 24 frames.
