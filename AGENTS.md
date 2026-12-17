# Repository Guidelines

MOV Trimmer is a frame-accurate movie editor that runs in a browser on macOS and Linux.

## Project Structure & Module Organization

- `app.py` runs the loopback HTTP server, validates requests, and schedules indexing, playback, and export jobs.
- `media.py` indexes decoded frames and builds FFmpeg commands for preview and export.
- `web/` contains the editor HTML, CSS, and vanilla JavaScript. Exports go to `exports/` by default. Keep generated exports and personal footage out of version control.

## Build, Test, and Development Commands

Run commands from the repository root. The app uses Python 3.10+ and FFmpeg 5.1+ with `ffprobe` and `libx264`. It uses the Python standard library and serves the browser files directly.

- `python3 app.py` starts the editor at `http://127.0.0.1:8765`. Use `--output-dir` to set the default export location.
- `python3 -m py_compile app.py media.py` and `node --check web/app.js` check Python and JavaScript syntax.

## Coding Style & Naming Conventions

Use four spaces in Python and two in JavaScript and CSS. Follow the surrounding naming style and make units explicit at interfaces. Keep source frame indices zero-based and endpoints inclusive. Derive elapsed timecode from the first decoded frame. Keep export an explicit button action so Enter can commit trim edits.

## Testing Guidelines

Use disposable constant- and variable-frame-rate clips for smoke tests. Check single-frame trims, the final frame, and invalid ranges. Use `ffprobe -count_frames` to verify exported frame counts. For example, 60 source frames at 60 FPS should export as 24 frames at 24 FPS. Verify that manual Minimax lengths follow `17k + 5` at 24 FPS and keep In fixed. Check the FPS subfolder and confirm the source file is preserved.

## Commit & Pull Request Guidelines

Use short, imperative commit subjects, such as `Validate trim ranges before export`. In pull requests, describe the user-visible change and how you verified it. Link an issue when relevant and include a screenshot or short recording for UI changes.
