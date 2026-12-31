import { Piano } from "../dist/index.js";
import { midiInput } from "./midi-input.js";
import { keyboard } from "./keyboard.js";

const $ = id => document.getElementById(id);
if (location.protocol === "file:" || !navigator.onLine) {
  const notice = new Blob([$("sample-notice").textContent], { type: "text/plain;charset=utf-8" });
  $("attribution").href = URL.createObjectURL(notice);
}

const piano = new Piano({ samples: window.pianoBank, normalize: true, onError: report });
const draw = keyboard(piano, report);
midiInput(piano);
const timeline = $("seek");
const clock = t => Math.floor(t / 60) + ":" + String(Math.floor(t % 60)).padStart(2, "0");
const fill = el => el.style.setProperty("--pct", (Number(el.value) / Number(el.max)) * 100 + "%");
const icon = (id, symbol, label) => {
  const button = $(id);
  button.querySelector("use").setAttribute("href", "#" + symbol);
  button.setAttribute("aria-label", label);
  button.title = label;
};
let piece, lastState, dragging = false;

function report(error) {
  $("error").hidden = !error;
  $("error-message").textContent = error?.message ?? "";
}
$("dismiss").onclick = () => report();

async function openFile(file) {
  if (!file) return;
  try {
    piece = await piano.load(file);
  } catch (error) {
    if (error.name !== "AbortError") report(error);
    return;
  }
  $("name").textContent = file.name.replace(/\.midi?$/i, "") || file.name;
  $("choose").hidden = true;
  for (const id of ["seek", "speed", "back", "play", "forward"]) $(id).disabled = false;
  $("duration").textContent = clock(piece.duration);
  dragging = false;
  timeline.max = piece.duration;
  $("loop").disabled = piece.duration < 0.1;
  updateLoop();
  report();
  updatePlayer();
  // Give the opening recordings a head start without delaying Play.
  piano.preload(4).catch(console.warn);
}

async function toggle() {
  if (piano.state === "playing" || piano.state === "loading") return piano.pause();
  report();
  try { await piano.play(); } catch (error) { report(error); }
}
function skip(seconds) {
  const { start, end } = piano.loop ?? { start: 0, end: piano.duration };
  const t = piano.currentTime + seconds;
  piano.currentTime = Math.max(start, Math.min(end, t));
}
function updateLoop(region = null) {
  piano.loop = region;
  const enabled = piano.loop !== null;
  $("loop").setAttribute("aria-expanded", String(enabled));
  $("editor").hidden = !enabled;
  const zone = $("repeat-zone");
  zone.hidden = !enabled;
  if (!enabled) return;
  const { start, end } = piano.loop;
  $("a").textContent = clock(start);
  $("b").textContent = clock(end);
  zone.style.left = start / piece.duration * 100 + "%";
  zone.style.right = (1 - end / piece.duration) * 100 + "%";
}

let lastFrame = 0;
function updatePlayer() {
  if (!piece) return draw(null, 0);
  const t = piano.currentTime;
  if (!dragging) {
    timeline.value = t;
    fill(timeline);
  }
  $("time").textContent = clock(Number(timeline.value));
  const { state } = piano;
  if (lastState !== state) {
    lastState = state;
    if (state === "loading") icon("play", "wait", "Cancel loading");
    else if (state === "playing") icon("play", "pause", "Pause");
    else icon("play", "start", "Play");
    $("play").classList.toggle("loading", state === "loading");
  }
  draw(piece, Number(timeline.value));
}

function frame() {
  lastFrame = performance.now();
  updatePlayer();
  requestAnimationFrame(frame);
}

// Embedded viewers can suspend animation frames while audio is running.
// Keep the transport in sync without starting a second animation loop.
setInterval(() => {
  if (piece && (piano.state === "playing" || piano.state !== lastState) && performance.now() - lastFrame > 200) {
    updatePlayer();
  }
}, 200);

$("open").onclick = $("choose").onclick = () => $("file").click();
$("file").onchange = e => { openFile(e.target.files[0]); e.target.value = ""; };
document.addEventListener("dragover", e => {
  if (!e.dataTransfer.types.includes("Files")) return;
  e.preventDefault();
  $("drop").hidden = false;
});
document.addEventListener("dragleave", e => { if (!e.relatedTarget) $("drop").hidden = true; });
document.addEventListener("drop", e => {
  e.preventDefault();
  $("drop").hidden = true;
  openFile(e.dataTransfer.files[0]);
});

$("play").onclick = toggle;
$("sound").onchange = e => { piano.synthOnly = e.target.value === "synth"; };
$("back").onclick = () => skip(-5);
$("forward").onclick = () => skip(5);
$("loop").onclick = () => updateLoop(piano.loop ? null : { start: 0 });
$("from").onclick = () => {
  const { currentTime: start, loop: { end } } = piano;
  if (start + 0.1 <= end) updateLoop({ start, end });
};
$("to").onclick = () => {
  const { currentTime: end, loop: { start } } = piano;
  if (end >= start + 0.1) updateLoop({ start, end });
};
$("clear").onclick = () => updateLoop();
timeline.oninput = () => { dragging = true; fill(timeline); };
timeline.onchange = () => {
  dragging = false;
  const t = Number(timeline.value);
  if (piano.loop && (t < piano.loop.start || t >= piano.loop.end)) updateLoop();
  piano.currentTime = t;
};
timeline.onpointercancel = () => { dragging = false; };

function mix(input, label, apply) {
  let timer, caption;
  function restore() {
    clearTimeout(timer);
    label.textContent = caption;
  }
  function update() {
    const value = input.valueAsNumber;
    caption = apply(value);
    input.setAttribute("aria-valuetext", Math.round(value * 100) + "%");
    fill(input);
    restore();
  }
  function showValue() {
    clearTimeout(timer);
    label.textContent = input.getAttribute("aria-valuetext");
    if (!input.matches(":active")) timer = setTimeout(restore, 700);
  }
  input.onpointerdown = showValue;
  input.oninput = () => { update(); showValue(); };
  input.onchange = input.onpointerup = () => {
    clearTimeout(timer);
    timer = setTimeout(restore, 700);
  };
  input.onpointercancel = input.onblur = restore;
  update();
  return update;
}
mix($("reverb"), document.querySelector('label[for="reverb"]'), value => {
  piano.reverb = value;
  return "Reverb";
});
const volume = mix($("volume"), $("mute"), value => {
  piano.volume = value;
  const mute = $("mute");
  mute.title = value ? "Mute" : "Unmute";
  mute.setAttribute("aria-label", mute.title + " volume");
  return value ? "Volume" : "Muted";
});
let beforeMute = piano.volume || 1;
$("mute").onclick = () => {
  if (piano.volume) beforeMute = piano.volume;
  $("volume").value = piano.volume ? 0 : beforeMute;
  volume();
};

for (const rate of [0.25, 0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 2]) {
  $("speed").add(new Option(rate + "×", rate, rate === 1, rate === 1));
}
$("speed").onchange = e => {
  piano.playbackRate = Number(e.target.value);
  $("rate").textContent = piano.playbackRate + "×";
};

document.addEventListener("keydown", e => {
  if (e.defaultPrevented || e.metaKey || e.altKey || e.ctrlKey || $("details").open) return;
  if (e.key === "Escape") {
    piano.resetLive();
    report();
  }
  if (e.key === "?") $("details").showModal();
  else if (e.target.matches("select, input") || (e.key === " " && e.target.matches("button"))) return;
  else if (piece && e.key === " ") { e.preventDefault(); if (!e.repeat) toggle(); }
  else if (piece && e.key === "ArrowLeft") skip(-5);
  else if (piece && e.key === "ArrowRight") skip(5);
});

frame();
