"""Run the MOV Trimmer on a local loopback HTTP server."""
import argparse
import json
import mimetypes
import os
import re
import secrets
import shutil
import tempfile
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from fractions import Fraction
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

from media import export_movie, inspect, make_proxy, preview_frame


WEB = Path(__file__).resolve().parent / "web"
STATIC = {"/": "index.html", "/app.js": "app.js", "/style.css": "style.css"}


class Workspace:
    def __init__(self, temp, output):
        self.temp = Path(temp)
        self.output = output
        self.clips = {}
        self.index_states = {}
        self.jobs = {}
        self.indexers = ThreadPoolExecutor(max_workers=1)
        self.exports = ThreadPoolExecutor(max_workers=1)
        self.previews = ThreadPoolExecutor(max_workers=1)
        self.frame_slots = threading.BoundedSemaphore(2)
        self.token = secrets.token_urlsafe()

    def index_movie(self, clip_id, path, name):
        progress = self.index_states[clip_id]
        progress.update(state="reading")
        try:
            clip = inspect(
                path, name,
                on_metadata=lambda duration: progress.update(state="indexing", duration=duration),
                on_progress=lambda frames, position: progress.update(frames=frames, position=position),
            )
        except (ValueError, OSError, KeyError, ZeroDivisionError) as error:
            shutil.rmtree(path.parent, ignore_errors=True)
            progress.update(state="error", error=str(error))
            return
        playback = {"frames": 0}
        future = self.previews.submit(self.proxy, clip, path.parent, playback)
        self.clips[clip_id] = clip, future, playback
        progress.update(state="ready")

    def proxy(self, clip, folder, progress):
        try:
            make_proxy(clip, folder / "preview.mp4", lambda frames: progress.update(frames=frames))
        except (ValueError, OSError) as error:
            return str(error)
        return None

    def export(self, job, clip, first, last, rate, size, lossless, folder=None, name="",
               minimax=False, minimax_frames=None):
        job["state"] = "running"
        try:
            label = f"{str(rate).replace('/', '-')}fps" if rate else "source-fps"
            folder = (folder or self.output) / label
            folder.mkdir(parents=True, exist_ok=True)
            extension = ".mkv" if lossless else ".mp4"
            stem = Path(clip.name).stem[:110] or "clip"
            basename = name or f"{stem}_f{first}-{last}"
            with tempfile.TemporaryDirectory(prefix=".trim-", dir=folder) as work:
                temporary = Path(work) / f"output{extension}"
                export_movie(clip, first, last, rate, size, lossless, temporary,
                             minimax=minimax, minimax_frames=minimax_frames,
                             progress=lambda frames, total: job.update(frames=frames, total=total))
                job["state"] = "saving"
                for suffix in range(10000):
                    tag = f"-{suffix + 1}" if suffix else ""
                    destination = folder / f"{basename}{tag}{extension}"
                    try:
                        os.link(temporary, destination)
                    except FileExistsError:
                        continue
                    break
                else:
                    raise ValueError("Too many exports with this name.")
            job.update(path=str(destination), state="done")
        except (ValueError, OSError) as error:
            job.update(error=str(error), state="error")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    @property
    def workspace(self):
        return self.server.workspace

    def reply(self, code, data, content_type="application/json"):
        if content_type == "application/json":
            data = json.dumps(data, ensure_ascii=True).encode()
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def permitted(self, mutation=False):
        expected = f"127.0.0.1:{self.server.server_port}"
        valid_host = self.headers.get("Host") == expected
        origin = self.headers.get("Origin")
        if valid_host and (not mutation or (
            origin in (None, f"http://{expected}")
            and secrets.compare_digest(self.headers.get("X-Trim-Token", "").encode(),
                                       self.workspace.token.encode())
        )):
            return True
        self.close_connection = True
        self.reply(403, {"error": "Open the app from its local server address."})
        return False

    def body_size(self):
        try:
            count = int(self.headers.get("Content-Length", ""))
        except ValueError:
            raise ValueError("The request needs a content length.") from None
        if count <= 0 or self.headers.get("Transfer-Encoding"):
            raise ValueError("Invalid request length.")
        return count

    def upload(self):
        count = self.body_size()
        name = Path(unquote(self.headers.get("X-Filename", "movie"))).name
        name = "".join(c for c in name if c.isprintable()) or "movie"
        clip_id = uuid.uuid4().hex
        folder = self.workspace.temp / clip_id
        folder.mkdir()
        try:
            path = folder / "source"
            with path.open("wb") as target:
                while count:
                    block = self.rfile.read(min(count, 1024 * 1024))
                    if not block:
                        raise ValueError("The upload ended early.")
                    target.write(block)
                    count -= len(block)
        except (OSError, ValueError):
            shutil.rmtree(folder, ignore_errors=True)
            raise
        self.workspace.index_states[clip_id] = {"state": "queued"}
        self.workspace.indexers.submit(self.workspace.index_movie, clip_id, path, name)
        self.reply(202, {"id": clip_id})

    def start_export(self):
        count = self.body_size()
        if count > 8192:
            raise ValueError("Export settings are too large.")
        data = json.loads(self.rfile.read(count))
        if not isinstance(data, dict):
            raise ValueError("Invalid export settings.")
        clip_id = data.get("id")
        if not isinstance(clip_id, str) or clip_id not in self.workspace.clips:
            raise ValueError("Load a movie first.")
        clip, _, _ = self.workspace.clips[clip_id]
        first, last = data.get("first"), data.get("last")
        if (type(first) is not int or type(last) is not int
                or not 0 <= first <= last < len(clip.pts)):
            raise ValueError("Enter a valid inclusive source frame range.")
        fps = data.get("fps", "")
        minimax = data.get("minimax", False)
        if type(minimax) is not bool:
            raise ValueError("Invalid Minimax setting.")
        minimax_frames = data.get("minimax_frames")
        if minimax_frames is not None and (
            not minimax or type(minimax_frames) is not int
            or not 5 <= minimax_frames <= 2**53 - 1 or (minimax_frames - 5) % 17
        ):
            raise ValueError("Choose a Minimax length of 5, 22, 39, 56, or another 17k + 5 value.")
        if not isinstance(fps, str) or (fps and not re.fullmatch(r"\d{1,6}(?:[./]\d{1,6})?", fps)):
            raise ValueError("Enter FPS as a number or fraction, such as 24 or 24000/1001.")
        rate = Fraction(24) if minimax else Fraction(fps) if fps else None
        if rate is not None and not Fraction(1, 1000) <= rate <= 1000:
            raise ValueError("Output FPS must be between 0.001 and 1000.")
        width, height = data.get("width"), data.get("height")
        size = None
        if width is not None or height is not None:
            if (type(width) is not int or type(height) is not int
                    or not 2 <= width <= 16384 or not 2 <= height <= 16384):
                raise ValueError("Enter both dimensions between 2 and 16384 pixels.")
            size = width, height
        mode = data.get("mode")
        if mode not in ("lossless", "mp4"):
            raise ValueError("Select an export format.")
        if mode == "mp4" and ((width or clip.width) % 2 or (height or clip.height) % 2):
            raise ValueError("MP4 needs even width and height. Set an even resize or use MKV.")
        folder = data.get("folder", "")
        name = data.get("name", "")
        if not isinstance(folder, str) or not isinstance(name, str):
            raise ValueError("Enter a folder path and a filename.")
        folder = folder.strip()
        name = name.strip()
        extension = ".mkv" if mode == "lossless" else ".mp4"
        if name.lower().endswith(extension):
            name = name[:-len(extension)].strip()
            if not name:
                raise ValueError("Enter a filename before the extension.")
        if (name in {".", ".."} or "/" in name or "\\" in name
                or any(not c.isprintable() for c in name) or len(name.encode()) > 180):
            raise ValueError("Use a filename without a path and keep it under 180 bytes.")
        if any(not c.isprintable() for c in folder):
            raise ValueError("Enter a valid output folder path.")
        try:
            folder = (self.workspace.output / Path(folder).expanduser()).resolve()
        except RuntimeError as error:
            raise ValueError("Could not resolve the output folder.") from error
        job_id = uuid.uuid4().hex
        job = {"state": "queued"}
        self.workspace.jobs[job_id] = job
        self.workspace.exports.submit(self.workspace.export, job, clip, first, last, rate,
                                      size, mode == "lossless", folder, name, minimax, minimax_frames)
        self.reply(202, {"id": job_id})

    def do_POST(self):
        if not self.permitted(mutation=True):
            return
        try:
            if self.path == "/api/clip":
                self.upload()
            elif self.path == "/api/export":
                self.start_export()
            else:
                self.close_connection = True
                self.reply(404, {"error": "Unknown endpoint."})
        except (ValueError, OSError, KeyError, ZeroDivisionError) as error:
            self.close_connection = True
            self.reply(400, {"error": str(error)})

    def serve_video(self, path):
        size = path.stat().st_size
        start, end = 0, size - 1
        range_header = self.headers.get("Range")
        if range_header:
            match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header)
            if match:
                first, last = match.groups()
                if first:
                    start = int(first)
                    end = min(end, int(last)) if last else end
                elif last:
                    start = max(0, size - int(last))
            if not match or not (first or last) or start > end:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
        self.send_response(206 if range_header else 200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        if range_header:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        with path.open("rb") as source:
            source.seek(start)
            remaining = end - start + 1
            while remaining:
                block = source.read(min(remaining, 1024 * 1024))
                self.wfile.write(block)
                remaining -= len(block)

    def get(self):
        path = urlsplit(self.path).path
        workspace = self.workspace
        if path in STATIC:
            name = STATIC[path]
            content_type = mimetypes.guess_type(name)[0]
            self.reply(200, (WEB / name).read_bytes(), f"{content_type}; charset=utf-8")
            return
        if path == "/api/config":
            self.reply(200, {"token": workspace.token, "output": str(workspace.output),
                             "home": str(Path.home())})
            return
        match = re.fullmatch(r"/api/job/([a-f0-9]{32})", path)
        if match and match[1] in workspace.jobs:
            self.reply(200, workspace.jobs[match[1]].copy())
            return
        match = re.fullmatch(r"/api/index/([a-f0-9]{32})", path)
        if match and match[1] in workspace.index_states:
            progress = workspace.index_states[match[1]].copy()
            if progress["state"] == "ready":
                clip, _, _ = workspace.clips[match[1]]
                start, end = clip.bounds(0, len(clip.pts) - 1)
                progress["clip"] = {
                    "id": match[1], "name": clip.name, "times": clip.times,
                    "fps": str(clip.rate), "duration": float(end - start),
                    "width": clip.width, "height": clip.height,
                }
            self.reply(200, progress)
            return
        match = re.fullmatch(r"/api/clip/([a-f0-9]{32})/(status|video|frame/(\d+))", path)
        if match and match[1] in workspace.clips:
            clip, future, playback = workspace.clips[match[1]]
            if match[2] == "status":
                ready = future.done()
                self.reply(200, {"ready": ready, "error": future.result() if ready else None,
                                 "frames": playback["frames"]})
                return
            if match[2] == "video" and future.done() and not future.result():
                self.serve_video(workspace.temp / match[1] / "preview.mp4")
                return
            if match[3] and 0 <= int(match[3]) < len(clip.pts):
                with workspace.frame_slots:
                    frame = preview_frame(clip, int(match[3]))
                if frame:
                    self.reply(200, frame, "image/jpeg")
                    return
        self.reply(404, {"error": "Resource unavailable."})

    def do_GET(self):
        if not self.permitted():
            return
        try:
            self.get()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except (OSError, ValueError) as error:
            self.reply(400, {"error": str(error)})

    def log_message(self, _format, *args):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--output-dir", type=Path, default=Path("exports"))
    args = parser.parse_args()
    if not all(shutil.which(tool) for tool in ("ffmpeg", "ffprobe")):
        parser.error("Install ffmpeg and ffprobe and make them available on PATH.")
    with tempfile.TemporaryDirectory(prefix="mov-trimmer-") as directory:
        workspace = Workspace(directory, args.output_dir.expanduser().resolve())
        with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
            server.workspace = workspace
            print(f"MOV Trimmer · http://127.0.0.1:{server.server_port}", flush=True)
            print(f"Exports · {workspace.output}", flush=True)
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                print("\nFinishing active media jobs…", flush=True)
            finally:
                workspace.indexers.shutdown(cancel_futures=True)
                workspace.exports.shutdown(cancel_futures=True)
                workspace.previews.shutdown(cancel_futures=True)


if __name__ == "__main__":
    main()
