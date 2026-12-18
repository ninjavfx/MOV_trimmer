const $ = (id) => document.getElementById(id);
const video = $("video");
let still = $("still");
const scrub = $("scrub");
const first = $("first");
const last = $("last");
const firstTime = $("first-time");
const lastTime = $("last-time");
const frameDuration = $("frame-duration");
const timeFormat = $("time-format");
const fps = $("fps");
const minimax = $("minimax");
const minimaxFrames = $("minimax-frames");
const maxMinimaxFrames = 17 * Math.floor((Number.MAX_SAFE_INTEGER - 5) / 17) + 5;
const outputFolder = $("output-folder");
const outputName = $("output-name");
const status = $("preview-status");
const playbackStatus = $("playback-status");
const sourceError = $("source-error");
const exportStatus = $("export-status");
const exportProgress = $("export-progress");
const config = request("/api/config");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let clip;
let index = 0;
let generation = 0;
let previewVersion = 0;
let frameRequest;
let frameURL;
let scrubTimer;
let scrubPreview;
let playerReady = false;
let exporting = false;
let playbackIntent = 0;
let trimStart = 0;
let trimEnd = 0;
let fpsBeforeMinimax = "";
let draftUsesDuration = false;

async function request(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Request failed.");
  return data;
}

function message(element, text, error = false) {
  element.textContent = text;
  element.hidden = !text;
  element.classList.toggle("error", error);
}

function showExportProgress(progress, started) {
  const elapsed = `${Math.floor((performance.now() - started) / 1000)}s elapsed`;
  if (progress.state === "queued") {
    message(exportStatus, `Export queued · ${elapsed}`);
    return;
  }
  const { frames = 0, total = 0 } = progress;
  if (progress.state === "saving" || (total > 0 && frames >= total)) {
    exportProgress.value = 99;
    message(exportStatus, `Finalizing export · ${elapsed}`);
    return;
  }
  if (frames > 0 && total > 0) {
    const percent = Math.min(99, Math.floor(100 * frames / total));
    exportProgress.value = percent;
    message(exportStatus,
      `Encoding · ${frames.toLocaleString()} / ${total.toLocaleString()} frames · ${percent}% · ${elapsed}`);
    return;
  }
  message(exportStatus, `Reading source for export · ${elapsed}`);
}

function timecode(seconds) {
  const millis = Math.round(seconds * 1000);
  const hours = Math.floor(millis / 3600000);
  const minutes = Math.floor(millis / 60000) % 60;
  const secs = Math.floor(millis / 1000) % 60;
  return [hours, minutes, secs].map((part) => String(part).padStart(2, "0")).join(":")
    + "." + String(millis % 1000).padStart(3, "0");
}

function frameAt(seconds, tolerance = 0.00001) {
  let lo = 0;
  let hi = clip.times.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (clip.times[mid] <= seconds + tolerance) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, lo - 1);
}

function updatePosition() {
  if (!clip) return;
  scrub.value = index;
  const clock = $("time-mode").getAttribute("aria-pressed") === "true"
    ? formatTrimTime(index) : timecode(clip.times[index]);
  $("position").value = `Frame ${index.toLocaleString()} · ${clock}`;
  $("prev").disabled = index === 0;
  $("next").disabled = index === clip.times.length - 1;
}

function cancelFramePreview() {
  frameRequest?.abort();
  return ++previewVersion;
}

async function renderFrame() {
  const version = cancelFramePreview();
  const url = `/api/clip/${clip.id}/frame/${index}`;
  status.textContent = "Loading source frame…";
  const request = new AbortController();
  frameRequest = request;
  let nextURL;
  try {
    const response = await fetch(url, { signal: request.signal });
    if (!response.ok) throw new Error("Could not load this source frame.");
    const blob = await response.blob();
    if (version !== previewVersion) return;
    nextURL = URL.createObjectURL(blob);
    const nextStill = still.cloneNode(false);
    nextStill.src = nextURL;
    await nextStill.decode();
    if (version !== previewVersion) return;
    stopScrubbing();
    nextStill.hidden = false;
    still.replaceWith(nextStill);
    still = nextStill;
    video.hidden = true;
    if (frameURL) URL.revokeObjectURL(frameURL);
    frameURL = nextURL;
    nextURL = undefined;
    status.textContent = "";
  } catch (error) {
    if (version === previewVersion && error.name !== "AbortError") {
      status.textContent = error.message;
    }
  } finally {
    if (nextURL) URL.revokeObjectURL(nextURL);
    if (frameRequest === request) frameRequest = undefined;
  }
}

function setPosition(frame) {
  playbackIntent++;
  video.pause();
  index = Math.min(clip.times.length - 1, Math.max(0, frame));
  updatePosition();
}

function stopScrubbing() {
  clearTimeout(scrubTimer);
  scrubTimer = undefined;
  scrubPreview = undefined;
}

function goTo(frame) {
  if (!clip) return;
  stopScrubbing();
  setPosition(frame);
  renderFrame();
}

function seekToFrame() {
  // Seek just inside the requested frame to account for container timestamp rounding.
  video.currentTime = clip.times[index] + 0.00002;
}

function updateScrubPreview() {
  if (!scrubPreview || !playerReady || video.seeking) return;
  if (scrubPreview.frame !== undefined && video.readyState >= video.HAVE_CURRENT_DATA) {
    video.hidden = false;
    still.hidden = true;
  }
  // Finish each seek before seeking to the latest slider position.
  if (scrubPreview.frame === index) return;
  scrubPreview.frame = index;
  seekToFrame();
}

function finishScrub() {
  if (scrubTimer === undefined) return;
  clearTimeout(scrubTimer);
  scrubTimer = undefined;
  renderFrame();
}

function scrubTimeline() {
  if (!clip) return;
  if (scrubTimer === undefined) {
    cancelFramePreview();
    status.textContent = "";
    scrubPreview ??= {};
  }
  setPosition(scrub.valueAsNumber);
  clearTimeout(scrubTimer);
  scrubTimer = setTimeout(finishScrub, 180);
  updateScrubPreview();
}

function nominalRate() {
  const [numerator, denominator = 1] = clip.fps.split("/");
  return Math.max(1, Math.round(numerator / denominator));
}

function formatTrimTime(frame) {
  if (timeFormat.value === "clock") return timecode(clip.times[frame]).replace(/\.000$/, "");
  const rate = nominalRate();
  const seconds = Math.floor(frame / rate);
  return [Math.floor(seconds / 60), seconds % 60, frame % rate]
    .map((part) => String(part).padStart(2, "0")).join(":");
}

function parseTrimTime(value, format = timeFormat.value) {
  const text = value.trim();
  if (format === "counter") {
    const fields = /^(\d+):([0-5]\d):(\d{2,})$/.exec(text);
    if (!fields || Number(fields[3]) >= nominalRate()) return NaN;
    return (Number(fields[1]) * 60 + Number(fields[2])) * nominalRate() + Number(fields[3]);
  }
  const fields = /^(\d+):([0-5]\d):([0-5]\d(?:\.\d{1,6})?)$/.exec(text);
  if (!fields) return NaN;
  const seconds = Number(fields[1]) * 3600 + Number(fields[2]) * 60 + Number(fields[3]);
  if (seconds > clip.duration + 0.0005) return NaN;
  const before = frameAt(seconds, 0);
  const after = before + 1;
  return (after < clip.times.length && clip.times[after] - seconds <= seconds - clip.times[before])
    ? after : before;
}

function setTrimMode(mode) {
  const frames = mode === "frames";
  $("frame-mode").setAttribute("aria-pressed", frames);
  $("time-mode").setAttribute("aria-pressed", !frames);
  $("frame-fields").hidden = !frames;
  $("time-fields").hidden = frames;
  $("time-hint").hidden = frames;
  first.disabled = last.disabled = !frames;
  firstTime.disabled = lastTime.disabled = frames;
  updateTrim();
}

function nearestMinimaxLength(frames) {
  const count = 17 * Math.max(0, Math.floor((frames - 5) / 17 + 0.5 + 1e-10)) + 5;
  return Math.min(count, maxMinimaxFrames);
}

function updateMinimaxLength(commit = false) {
  $("minimax-settings").hidden = !minimax.checked;
  minimaxFrames.disabled = !minimax.checked;
  if (!minimax.checked) return null;

  const sourceEnd = clip && (clip.times[trimEnd + 1] ?? clip.duration);
  const automatic = clip ? nearestMinimaxLength((sourceEnd - clip.times[trimStart]) * 24) : null;
  const typed = minimaxFrames.valueAsNumber;
  const manual = Number.isSafeInteger(typed) && typed > 0;
  const invalid = minimaxFrames.validity.badInput || (minimaxFrames.value !== "" && !manual);
  const count = manual ? nearestMinimaxLength(typed) : automatic;
  minimaxFrames.setCustomValidity(invalid ? "Enter a positive whole number of output frames." : "");
  minimaxFrames.placeholder = automatic === null ? "Auto" : `Auto (${automatic})`;
  if (commit && manual) minimaxFrames.value = count;
  $("minimax-length").value = !invalid && count !== null
    ? `${count.toLocaleString()} output frames at 24 FPS · ${timecode(count / 24)}` : "";
  $("minimax-shorter").disabled = invalid || count === null || count <= 5;
  $("minimax-longer").disabled = invalid || count === maxMinimaxFrames;
  return count;
}

function stepMinimaxLength(delta) {
  const current = updateMinimaxLength();
  minimaxFrames.value = current === null ? 5 : Math.min(maxMinimaxFrames, Math.max(5, current + delta));
  updateMinimaxLength(true);
}

function updateTrim(edited) {
  if (!clip) return;
  const length = trimEnd - trimStart + 1;
  frameDuration.max = clip.times.length - trimStart;
  for (const [input, value] of [
    [first, trimStart], [last, trimEnd], [frameDuration, length],
    [firstTime, formatTrimTime(trimStart)], [lastTime, formatTrimTime(trimEnd)],
  ]) {
    if (input !== edited) input.value = value;
    input.setCustomValidity("");
  }
  $("time-hint").textContent = timeFormat.value === "clock"
    ? "Use HH:MM:SS or add .mmm. Times snap to the nearest source frame."
    : `Uses a ${nominalRate()} FPS frame counter starting at 00:00:00.`;
  const selection = $("selection");
  selection.style.visibility = "visible";
  const total = Math.max(1, clip.times.length - 1);
  selection.style.left = `${trimStart / total * 100}%`;
  selection.style.width = `${(trimEnd - trimStart) / total * 100}%`;
  const endTime = clip.times[trimEnd + 1] ?? clip.duration;
  const seconds = endTime - clip.times[trimStart];
  $("duration").value = `${length.toLocaleString()} source frames · ${timecode(seconds)}`;
  updateMinimaxLength();
  updateOutput();
}

function editTrim(input, commit) {
  if (!clip) {
    if (input === frameDuration) draftUsesDuration = Boolean(input.value);
    if ((input === last || input === lastTime) && input.value) draftUsesDuration = false;
    if (input === firstTime || input === lastTime) input.dataset.format = timeFormat.value;
    return;
  }
  const editingStart = input === first || input === firstTime;
  const editingTime = input === firstTime || input === lastTime;
  const frame = input === frameDuration ? trimStart + input.valueAsNumber - 1
    : editingTime ? parseTrimTime(input.value) : input.valueAsNumber;
  const start = editingStart ? frame : trimStart;
  const end = editingStart ? trimEnd : frame;
  const valid = Number.isInteger(frame) && start >= 0 && end >= start && end < clip.times.length;
  if (!valid) {
    input.setCustomValidity(input === frameDuration
      ? "Enter a duration that fits between the In point and the end of the movie."
      : "Enter a valid source position within the movie and keep In at or before Out.");
    if (commit) input.reportValidity();
    return;
  }
  trimStart = start;
  trimEnd = end;
  updateTrim(commit ? undefined : input);
  if (commit) goTo(frame);
}

function resetTrimDraft() {
  draftUsesDuration = false;
  for (const input of [first, last, firstTime, lastTime, frameDuration]) {
    input.value = "";
    input.removeAttribute("max");
    input.removeAttribute("data-format");
    input.setCustomValidity("");
  }
  first.placeholder = "0";
  firstTime.placeholder = "00:00:00";
  last.placeholder = lastTime.placeholder = "End of movie";
  frameDuration.placeholder = "To Out";
  $("time-hint").textContent = "Timecodes will resolve against the indexed source frames.";
  $("duration").value = "Enter a range while the movie is indexing.";
}

function applyTrimDraft() {
  const useFrames = $("frame-mode").getAttribute("aria-pressed") === "true";
  const startInput = useFrames ? first : firstTime;
  const endInput = useFrames ? last : lastTime;
  const duration = draftUsesDuration ? frameDuration.valueAsNumber : null;
  const finalFrame = clip.times.length - 1;
  const start = readDraftBoundary(startInput, useFrames ? firstTime : first, 0);
  const end = duration === null
    ? readDraftBoundary(endInput, useFrames ? lastTime : last, finalFrame)
    : start + duration - 1;
  const validStart = Number.isInteger(start) && start >= 0 && start <= finalFrame;
  const validEnd = Number.isInteger(end) && end >= start && end <= finalFrame;
  const pendingStart = startInput.value;
  const pendingEndInput = duration === null ? endInput : frameDuration;
  const pendingEnd = pendingEndInput.value;

  trimStart = validStart ? start : 0;
  trimEnd = validStart && validEnd ? end : finalFrame;
  updateTrim();
  if (!validStart) {
    startInput.value = pendingStart;
    startInput.setCustomValidity("The draft In point falls outside the movie. Enter a valid In point.");
  } else if (!validEnd) {
    pendingEndInput.value = pendingEnd;
    pendingEndInput.setCustomValidity("The draft range does not fit the movie. Enter a valid Out point or duration.");
  }
}

function readDraftBoundary(primary, alternate, fallback) {
  const input = primary.value.trim() ? primary : alternate;
  if (!input.value.trim()) return fallback;
  return input.type === "number" ? input.valueAsNumber : parseTrimTime(input.value, input.dataset.format);
}

function mark(input) {
  if (!clip) return;
  goTo(index);
  if (input === first) {
    trimStart = index;
    trimEnd = Math.max(trimEnd, index);
  } else {
    trimEnd = index;
    trimStart = Math.min(trimStart, index);
  }
  updateTrim();
}

function rateFolder(value) {
  if (!value) return "source-fps";
  if (!/^\d{1,6}(?:[./]\d{1,6})?$/.test(value)) return "";
  const [integer, part] = value.split(/[./]/);
  let numerator = Number(integer);
  let denominator = 1;
  if (value.includes(".")) {
    denominator = 10 ** part.length;
    numerator = numerator * denominator + Number(part);
  } else if (value.includes("/")) {
    denominator = Number(part);
  }
  if (!denominator || numerator / denominator < 0.001 || numerator / denominator > 1000) return "";
  let a = numerator;
  let b = denominator;
  while (b) [a, b] = [b, a % b];
  return denominator === a ? `${numerator / a}fps` : `${numerator / a}-${denominator / a}fps`;
}

async function updateOutput() {
  const { output, home } = await config;
  const folder = rateFolder(fps.value.trim());
  fps.setCustomValidity(folder ? "" : "Enter FPS as a number or fraction between 0.001 and 1000.");
  const typed = outputFolder.value.trim().replace(/^~(?=\/|$)/, home);
  const root = typed.startsWith("/") ? typed : `${output}/${typed}`;
  const parts = [];
  for (const part of root.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  outputFolder.placeholder = output;
  const extension = $("mode").value === "mp4" ? ".mp4" : ".mkv";
  const suggested = clip ? `${clip.name.replace(/^(.+)\.[^.]*$/, "$1")}_f${trimStart}-${trimEnd}` : "";
  outputName.placeholder = suggested || "Source name and range";
  const name = outputName.value.trim() || suggested;
  const filename = name ? (name.toLowerCase().endsWith(extension) ? name : name + extension) : "";
  $("destination").textContent = "/" + [...parts, folder, filename].filter(Boolean).join("/");
}

function showOpenProgress(stage, detail, percent) {
  const heading = $("open-stage");
  if (heading.textContent !== stage) heading.textContent = stage;
  $("open-detail").textContent = detail;
  const meter = $("open-meter");
  if (percent === undefined) meter.removeAttribute("value");
  else meter.value = percent;
}

function upload(file, token) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/clip");
    xhr.setRequestHeader("X-Trim-Token", token);
    xhr.setRequestHeader("X-Filename", encodeURIComponent(file.name));
    xhr.responseType = "json";
    xhr.upload.onprogress = (event) => {
      const percent = event.lengthComputable && event.total > 0
        ? Math.floor(event.loaded / event.total * 100) : undefined;
      showOpenProgress("Copying movie locally", percent === undefined ? "" : `${percent}% copied`, percent);
    };
    xhr.onload = () => {
      if (xhr.status !== 202) reject(new Error(xhr.response?.error || "Could not open this movie."));
      else resolve(xhr.response);
    };
    xhr.onerror = () => reject(new Error("Connection to the local server was interrupted."));
    xhr.send(file);
  });
}

async function waitForIndex(id) {
  const started = performance.now();
  while (true) {
    const progress = await request(`/api/index/${id}`);
    if (progress.state === "ready") return progress.clip;
    if (progress.state === "error") throw new Error(progress.error);
    const elapsed = `${Math.floor((performance.now() - started) / 1000)}s elapsed`;
    if (progress.state === "indexing") {
      const frames = progress.frames ?? 0;
      const estimate = progress.duration && frames > 0
        ? Math.min(99, Math.floor(100 * progress.position / progress.duration)) : undefined;
      const scanned = frames ? ` · ${timecode(progress.position)} scanned` : "";
      const percent = estimate === undefined ? "" : ` · ~${estimate}%`;
      showOpenProgress("Indexing source frames",
        `${frames.toLocaleString()} frames${scanned}${percent} · ${elapsed}`, estimate);
    } else {
      const stage = progress.state === "queued" ? "Waiting to index movie" : "Reading movie metadata";
      showOpenProgress(stage, elapsed);
    }
    await sleep(performance.now() - started < 1000 ? 180 : 650);
  }
}

let loading = false;
async function openMovie(file) {
  if (!file || loading) return;
  loading = true;
  const current = ++generation;
  playbackIntent++;
  playerReady = false;
  clip = null;
  stopScrubbing();
  cancelFramePreview();
  still.removeAttribute("src");
  if (frameURL) URL.revokeObjectURL(frameURL);
  frameURL = undefined;
  video.pause();
  video.removeAttribute("src");
  video.load();
  still.hidden = video.hidden = true;
  $("empty").hidden = true;
  $("open-progress").hidden = false;
  $("controls").disabled = false;
  $("export").disabled = scrub.disabled = true;
  $("jump-in").disabled = $("jump-out").disabled = true;
  for (const id of ["play", "prev", "next", "mark-in", "mark-out"]) $(id).disabled = true;
  $("clip-name").textContent = file.name;
  $("clip-info").textContent = "Reading source movie";
  $("position").value = "—";
  resetTrimDraft();
  $("width").value = $("height").value = "";
  $("width").placeholder = $("height").placeholder = "Source";
  updateMinimaxLength();
  $("selection").style.visibility = "hidden";
  message(sourceError, "");
  status.textContent = playbackStatus.textContent = "";
  showOpenProgress("Opening movie", "");
  try {
    const { token } = await config;
    const { id } = await upload(file, token);
    showOpenProgress("Reading movie metadata", "");
    clip = await waitForIndex(id);
    loading = false;
    $("open-progress").hidden = true;
    const total = clip.times.length;
    const [numerator, denominator = 1] = clip.fps.split("/");
    const sourceRate = (numerator / denominator).toLocaleString(undefined, { maximumFractionDigits: 3 });
    $("clip-info").textContent = `${clip.width} × ${clip.height} · ${sourceRate} FPS · ${total.toLocaleString()} frames`;
    first.max = last.max = scrub.max = total - 1;
    $("width").placeholder = clip.width;
    $("height").placeholder = clip.height;
    $("controls").disabled = scrub.disabled = false;
    $("export").disabled = exporting;
    $("mark-in").disabled = $("mark-out").disabled = false;
    $("jump-in").disabled = $("jump-out").disabled = false;
    applyTrimDraft();
    goTo(trimStart);
    playbackStatus.textContent = "Preparing playback · frame stepping available";
    while (current === generation) {
      const progress = await request(`/api/clip/${clip.id}/status`);
      if (current !== generation) return;
      if (progress.error) {
        playbackStatus.textContent = "";
        message(sourceError, `Playback preview failed. Frame stepping and export are available. ${progress.error}`, true);
        return;
      }
      if (progress.ready) {
        video.src = `/api/clip/${clip.id}/video`;
        return;
      }
      if (progress.frames > 0) {
        const percent = Math.min(99, Math.floor(progress.frames / total * 100));
        playbackStatus.textContent = `Preparing playback · ${percent}%`;
      }
      await sleep(600);
    }
  } catch (error) {
    if (current !== generation) return;
    loading = false;
    if (!clip) $("controls").disabled = true;
    $("open-progress").hidden = true;
    $("empty").hidden = Boolean(clip);
    if (!clip) $("clip-info").textContent = "Could not open movie";
    playbackStatus.textContent = "";
    status.textContent = "";
    message(sourceError, error.message, true);
  }
}

async function togglePlayback() {
  if (!clip || !playerReady) return;
  if (!video.paused) {
    goTo(index);
    return;
  }
  const intent = ++playbackIntent;
  if (index === clip.times.length - 1) index = 0;
  stopScrubbing();
  cancelFramePreview();
  seekToFrame();
  status.textContent = "";
  try {
    await video.play();
    if (intent === playbackIntent && !video.paused) {
      video.hidden = false;
      still.hidden = true;
    }
  } catch (error) {
    if (intent === playbackIntent) {
      renderFrame();
      message(sourceError, error.message, true);
    }
  }
}

function playbackPosition(seconds) {
  if (!clip || video.paused) return;
  index = frameAt(seconds);
  updatePosition();
}

if ("requestVideoFrameCallback" in video) {
  const tick = (_now, metadata) => {
    playbackPosition(metadata.mediaTime);
    video.requestVideoFrameCallback(tick);
  };
  video.requestVideoFrameCallback(tick);
} else {
  video.addEventListener("timeupdate", () => playbackPosition(video.currentTime));
}
video.addEventListener("loadedmetadata", () => {
  playerReady = true;
  playbackStatus.textContent = "";
  $("play").disabled = false;
  updateScrubPreview();
});
video.addEventListener("seeked", updateScrubPreview);
video.addEventListener("error", () => {
  if (!video.getAttribute("src")) return;
  playerReady = false;
  playbackStatus.textContent = "";
  $("play").disabled = true;
  message(sourceError, "This browser could not play the proxy. Source-frame stepping is available.", true);
});
video.addEventListener("play", () => {
  $("play").textContent = "❚❚";
  $("play").title = "Pause";
  $("play").setAttribute("aria-label", "Pause");
});
video.addEventListener("pause", () => {
  $("play").textContent = "▶";
  $("play").title = "Play";
  $("play").setAttribute("aria-label", "Play");
});
video.addEventListener("ended", () => {
  if (clip) goTo(clip.times.length - 1);
});

$("file").addEventListener("change", (event) => {
  openMovie(event.target.files[0]);
  event.target.value = "";
});
const screen = $("screen");
screen.addEventListener("dragover", (event) => {
  event.preventDefault();
  screen.classList.add("drag");
});
screen.addEventListener("dragleave", () => screen.classList.remove("drag"));
screen.addEventListener("drop", (event) => {
  event.preventDefault();
  screen.classList.remove("drag");
  openMovie(event.dataTransfer.files[0]);
});
scrub.addEventListener("input", scrubTimeline);
scrub.addEventListener("change", finishScrub);
$("prev").addEventListener("click", () => goTo(index - 1));
$("next").addEventListener("click", () => goTo(index + 1));
$("play").addEventListener("click", togglePlayback);
$("mark-in").addEventListener("click", () => mark(first));
$("mark-out").addEventListener("click", () => mark(last));
$("jump-in").addEventListener("click", () => goTo(trimStart));
$("jump-out").addEventListener("click", () => goTo(trimEnd));
for (const input of [first, last, firstTime, lastTime, frameDuration]) {
  input.addEventListener("input", () => editTrim(input, false));
  input.addEventListener("change", () => editTrim(input, true));
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    editTrim(input, true);
  });
}
$("frame-mode").addEventListener("click", () => {
  setTrimMode("frames");
  updatePosition();
});
$("time-mode").addEventListener("click", () => {
  setTrimMode("time");
  updatePosition();
});
timeFormat.addEventListener("change", () => {
  updateTrim();
  updatePosition();
});
minimax.addEventListener("change", () => {
  if (minimax.checked) {
    fpsBeforeMinimax = fps.value;
    fps.value = "24";
  } else {
    fps.value = fpsBeforeMinimax;
  }
  fps.readOnly = minimax.checked;
  updateMinimaxLength();
  updateOutput();
});
minimaxFrames.addEventListener("input", () => updateMinimaxLength());
minimaxFrames.addEventListener("change", () => updateMinimaxLength(true));
minimaxFrames.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  updateMinimaxLength(true);
  minimaxFrames.reportValidity();
});
$("minimax-shorter").addEventListener("click", () => stepMinimaxLength(-17));
$("minimax-longer").addEventListener("click", () => stepMinimaxLength(17));
for (const input of [fps, outputFolder, outputName]) {
  input.addEventListener("input", updateOutput);
}
$("mode").addEventListener("change", updateOutput);
document.addEventListener("keydown", (event) => {
  if (!clip || event.altKey || event.ctrlKey || event.metaKey
      || event.target.closest("input, select, textarea")
      || (event.key === " " && event.target.closest("button, label"))) return;
  const action = {
    " ": togglePlayback, ArrowLeft: () => goTo(index - 1), ArrowRight: () => goTo(index + 1),
    i: () => mark(first), o: () => mark(last),
  }[event.key];
  if (action) {
    event.preventDefault();
    action();
  }
});
updateOutput().catch((error) => message(sourceError, error.message, true));
$("settings").addEventListener("submit", (event) => event.preventDefault());
$("export").addEventListener("click", async () => {
  if (!clip || exporting) return;
  updateMinimaxLength(true);
  if (!$("settings").reportValidity()) return;
  const data = {
    id: clip.id, first: trimStart, last: trimEnd,
    fps: fps.value.trim(), width: $("width").valueAsNumber || null,
    height: $("height").valueAsNumber || null, mode: $("mode").value,
    folder: outputFolder.value.trim(), name: outputName.value.trim(), minimax: minimax.checked,
    minimax_frames: minimax.checked && minimaxFrames.value ? minimaxFrames.valueAsNumber : null,
  };
  if ((data.width === null) !== (data.height === null)) {
    exportProgress.hidden = true;
    message(exportStatus, "Enter both width and height, or leave both blank.", true);
    return;
  }
  exporting = $("export").disabled = true;
  const started = performance.now();
  exportProgress.removeAttribute("value");
  exportProgress.hidden = false;
  message(exportStatus, "Starting export…");
  try {
    const { token } = await config;
    const job = await request("/api/export", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Trim-Token": token },
      body: JSON.stringify(data),
    });
    while (true) {
      const progress = await request(`/api/job/${job.id}`);
      if (progress.state === "done") {
        exportProgress.value = 100;
        message(exportStatus, `Saved to ${progress.path}`);
        break;
      }
      if (progress.state === "error") throw new Error(progress.error);
      showExportProgress(progress, started);
      await sleep(500);
    }
  } catch (error) {
    exportProgress.hidden = true;
    message(exportStatus, error.message, true);
  } finally {
    exporting = false;
    $("export").disabled = loading || !clip;
  }
});
