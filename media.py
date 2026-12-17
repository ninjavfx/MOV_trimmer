"""Source-frame indexing and FFmpeg operations."""
import json
import subprocess
import tempfile
import time
from bisect import bisect_left
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path


INPUT_OPTIONS = [
    "-protocol_whitelist", "file",
    "-format_whitelist", "mov,matroska,avi,mxf,mpegts,mpeg,flv,ogg,asf",
]


@dataclass
class Clip:
    path: Path
    name: str
    stream: dict
    audio: list
    time_base: Fraction
    pts: list
    end_pts: int
    rate: Fraction
    width: int
    height: int

    @property
    def times(self):
        return [float((pts - self.pts[0]) * self.time_base) for pts in self.pts]

    def bounds(self, first, last):
        start = self.pts[first] * self.time_base
        end = (self.pts[last + 1] if last + 1 < len(self.pts) else self.end_pts)
        return start, end * self.time_base


def run(args):
    result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode:
        message = result.stderr.decode(errors="replace").strip()
        raise ValueError(message[-2000:] or "FFmpeg could not process this file.")
    return result.stdout


def probe(path, *args):
    return json.loads(run(["ffprobe", "-v", "error", *INPUT_OPTIONS, *args,
                           "-of", "json", str(path)]))


def output_lines(command, failure_message):
    with tempfile.TemporaryFile() as errors, subprocess.Popen(
        command, stdout=subprocess.PIPE, stderr=errors, text=True, errors="replace"
    ) as process:
        try:
            yield from process.stdout
            if process.wait():
                errors.seek(0)
                message = errors.read().decode(errors="replace").strip()
                raise ValueError(message[-2000:] or failure_message)
        finally:
            if process.poll() is None:
                process.kill()


def encoded_frames(command, failure_message):
    for line in output_lines(command, failure_message):
        key, _, value = line.strip().partition("=")
        if key == "frame" and value.strip().isdigit():
            yield int(value)


def index_frames(path, stream, time_base, progress):
    command = [
        # Use the decoder's automatic thread count instead of ffprobe's one-thread default.
        "ffprobe", "-v", "error", "-threads", "0", *INPUT_OPTIONS,
        "-select_streams", str(stream["index"]),
        "-show_frames", "-show_entries", "frame=best_effort_timestamp,duration,pkt_duration",
        "-of", "compact", str(path),
    ]
    pts = []
    last_duration = 0
    last_update = 0
    for line in output_lines(command, "FFprobe could not index this movie."):
        if not line.startswith("frame|"):
            continue
        fields = dict(item.split("=", 1) for item in line.strip().split("|")[1:] if "=" in item)
        timestamp = fields.get("best_effort_timestamp")
        if timestamp in (None, "N/A"):
            raise ValueError("Could not index the video's presentation timestamps.")
        timestamp = int(timestamp)
        if pts and timestamp <= pts[-1]:
            raise ValueError("The movie needs strictly increasing frame timestamps.")
        pts.append(timestamp)
        duration = fields.get("duration", fields.get("pkt_duration", "N/A"))
        last_duration = int(duration) if duration != "N/A" else 0
        now = time.monotonic()
        if progress and now - last_update >= 0.2:
            progress(len(pts), float((timestamp - pts[0]) * time_base))
            last_update = now
    if not pts:
        raise ValueError("The movie has no decodable video frames.")
    if progress:
        progress(len(pts), float((pts[-1] - pts[0]) * time_base))
    return pts, last_duration


def inspect(path, name, on_metadata=None, on_progress=None):
    info = probe(path, "-show_streams", "-show_format")
    streams = info.get("streams", [])
    stream = next((s for s in streams if s["codec_type"] == "video"
                   and not s.get("disposition", {}).get("attached_pic")), None)
    if stream is None:
        raise ValueError("The file has no video stream.")
    time_base = Fraction(stream["time_base"])
    if on_metadata:
        durations = (stream.get("duration"), info.get("format", {}).get("duration"))
        estimated = next((float(value) for value in durations
                          if value not in (None, "N/A") and float(value) > 0), None)
        on_metadata(estimated)
    pts, last_duration = index_frames(path, stream, time_base, on_progress)
    rate = Fraction(next((stream[key] for key in ("avg_frame_rate", "r_frame_rate")
                          if stream.get(key) not in (None, "0/0", "0/1")), "30"))
    if last_duration <= 0:
        last_duration = pts[-1] - pts[-2] if len(pts) > 1 else max(1, round(1 / rate / time_base))
    audio = [s for s in streams if s["codec_type"] == "audio"]
    rotation = next((side["rotation"] for side in stream.get("side_data_list", [])
                     if "rotation" in side), 0)
    width, height = stream["width"], stream["height"]
    if round(rotation) % 180 == 90:
        width, height = height, width
    return Clip(path, name, stream, audio, time_base, pts, pts[-1] + last_duration,
                rate, width, height)


def seconds(value):
    return f"{float(value):.9f}"


def input_args(clip, *seek):
    return ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-copyts",
            *INPUT_OPTIONS, *seek, "-i", str(clip.path), "-map", f"0:{clip.stream['index']}"]


def preview_frame(clip, index):
    options = [
        "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe", "pipe:1",
    ]
    scale = "scale=w='min(iw,1280)':h=-2"
    timestamp = clip.pts[index] * clip.time_base
    if timestamp > max(0, clip.pts[0] * clip.time_base) + 2:
        seek = ["-seek_timestamp", "1", "-noaccurate_seek", "-ss", seconds(timestamp - 1)]
        filters = f"settb={clip.time_base},select=eq(pts\\,{clip.pts[index]}),{scale}"
        try:
            image = run([*input_args(clip, *seek), "-an", "-vf", filters, *options])
        except ValueError:
            image = b""
        if image:
            return image
    return run([*input_args(clip), "-an", "-vf", f"select=eq(n\\,{index}),{scale}", *options])


def audio_args(clip, start, end, lossless=False, first_only=False, output_duration=None):
    args = []
    for i, stream in enumerate(clip.audio[:1] if first_only else clip.audio):
        sample_format = stream.get("sample_fmt", "").removesuffix("p")
        pcm = {"u8": "pcm_u8", "s16": "pcm_s16le", "s32": "pcm_s32le",
               "s64": "pcm_s64le", "flt": "pcm_f32le", "dbl": "pcm_f64le"}
        codec = pcm.get(sample_format, "pcm_f64le") if lossless else "aac"
        filters = f"atrim=start={seconds(start)}:end={seconds(end)},asetpts=PTS-({seconds(start)})/TB"
        if output_duration is not None:
            filters += f",apad,atrim=end={seconds(output_duration)}"
        args += ["-map", f"0:{stream['index']}", f"-c:a:{i}", codec, f"-filter:a:{i}", filters]
        if not lossless:
            args += [f"-b:a:{i}", "192k"]
    return args


def make_proxy(clip, destination, progress=None):
    start, end = clip.bounds(0, len(clip.pts) - 1)
    command = [
        *input_args(clip), "-vf",
        "setpts=PTS-STARTPTS,scale=w='max(2,trunc(min(iw,960)/2)*2)':h=-2,format=yuv420p",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "24", "-g", "24",
        "-fps_mode", "passthrough", "-enc_time_base", "1:90000",
        *audio_args(clip, start, end, first_only=True),
        "-movflags", "+faststart", "-progress", "pipe:1", str(destination),
    ]
    for frames in encoded_frames(command, "FFmpeg could not build the playback preview."):
        if progress:
            progress(frames)


def export_movie(clip, first, last, rate, size, lossless, destination, minimax=False,
                 minimax_frames=None, progress=None):
    start, end = clip.bounds(first, last)
    frame_count = last - first + 1
    output_duration = None
    audio_end = end
    if minimax:
        rate = Fraction(24)
        if minimax_frames is None:
            k = max(0, int(((end - start) * rate - 5) / 17 + Fraction(1, 2)))
            minimax_frames = 17 * k + 5
        frame_count = minimax_frames
        output_duration = frame_count / rate
        end = start + output_duration
        last = bisect_left(clip.pts, end / clip.time_base, lo=first + 1) - 1
        audio_end = min(end, clip.end_pts * clip.time_base)
    filters = [f"trim=start_frame={first}:end_frame={last + 1}", "setpts=PTS-STARTPTS"]
    if rate is not None:
        if not minimax:
            frame_count = max(1, int((end - start) * rate + Fraction(1, 2)))
        final_frame_start = clip.pts[last] * clip.time_base
        filters += [f"tpad=stop_mode=clone:stop_duration={seconds(end - final_frame_start + 2 / rate)}",
                    f"fps=fps={rate}:start_time=0", f"trim=end_frame={frame_count}"]
    if size is not None:
        width, height = size
        filters += [f"scale={width}:{height}:flags=lanczos", "setsar=1"]
    if lossless:
        pixel = clip.stream["pix_fmt"]
        # FFV1 stores packed RGB as BGR0/BGRA. These are channel layout changes.
        if pixel in {"rgb24", "bgr24", "rgba", "argb", "abgr", "rgb0", "0rgb", "0bgr"}:
            pixel = "bgra" if pixel in {"rgba", "argb", "abgr"} else "bgr0"
            filters += ["scale=iw:ih", f"format={pixel}"]
        elif pixel in {"nv12", "nv21", "p010le", "p016le"}:
            pixel = {"nv12": "yuv420p", "nv21": "yuv420p",
                     "p010le": "yuv420p10le", "p016le": "yuv420p16le"}[pixel]
            filters += ["scale=iw:ih", f"format={pixel}"]
        elif pixel.startswith("yuvj"):
            pixel = pixel.replace("yuvj", "yuv", 1)
            filters += ["scale=in_range=full:out_range=full", f"format={pixel}"]
        video = ["-c:v", "ffv1", "-level", "3", "-pix_fmt", f"+{pixel}"]
    else:
        filters += ["format=yuv420p"]
        video = ["-c:v", "libx264", "-preset", "medium", "-crf", "16", "-movflags", "+faststart"]
    command = [
        *input_args(clip), "-vf", ",".join(filters), *video,
        "-fps_mode", "passthrough", "-enc_time_base", str(1 / rate if rate else clip.time_base),
        *audio_args(clip, start, audio_end, lossless=lossless, output_duration=output_duration),
        "-map_chapters", "-1", "-progress", "pipe:1",
        str(destination),
    ]
    if progress:
        progress(0, frame_count)
    for frames in encoded_frames(command, "FFmpeg could not export this clip."):
        if progress:
            progress(frames, frame_count)
