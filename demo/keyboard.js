const names = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];
const black = p => names[p % 12].endsWith("♯");

export function keyboard(piano, report) {
  const container = document.querySelector("#keys");
  const canvas = document.querySelector("canvas");
  const ctx = canvas.getContext("2d");
  const style = getComputedStyle(canvas);
  const keys = new Map(), live = new Map();
  const letters = "awsedftgyhujk";
  const range = document.querySelector("#key-range");
  let base = 60, lowestC, highestC;
  let width, height, count, previous = -1, piece;
  let touchReady = false;
  let first = 0, previousKeys = "";

  function release(id) {
    const held = live.get(id);
    if (!held) return;
    live.delete(id);
    held.release?.();
    previous = -1;
  }
  function press(id, pitch, velocity = 75, touch = false) {
    if (live.get(id)?.pitch === pitch) return;
    release(id);
    const held = { pitch };
    live.set(id, held);
    previous = -1;
    function start() {
      held.start = undefined;
      piano.noteOn(pitch, velocity).then(off => {
        if (live.get(id) !== held) off();
        else held.release = off;
      }).catch(error => {
        if (live.get(id) === held) release(id);
        report(error);
      });
    }
    if (touch && !touchReady) held.start = start;
    else start();
  }
  function releaseAll() {
    for (const id of live.keys()) release(id);
  }
  function focus(pitch) {
    for (const [p, key] of keys) key.element.tabIndex = p === pitch ? 0 : -1;
    keys.get(pitch)?.element.focus({ preventScroll: true });
  }
  function setOctave(pitch) {
    // Keep the entire A–K span on the visible keyboard.
    base = Math.max(lowestC, Math.min(pitch, highestC - 12));
    for (const [p, { element }] of keys) {
      const shortcut = letters[p - base];
      if (shortcut) element.setAttribute("aria-keyshortcuts", shortcut.toUpperCase());
      else element.removeAttribute("aria-keyshortcuts");
    }
    range.textContent = `C${base / 12 - 1} to C${base / 12}`;
  }
  function resize() {
    const ratio = window.devicePixelRatio || 1;
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    const [from, to] = width < 530 ? [36, 84] : width < 810 ? [24, 96] : [21, 108];
    lowestC = Math.ceil(from / 12) * 12;
    highestC = to;
    const pitches = Array.from({length: to - from + 1}, (_, i) => from + i);
    count = pitches.filter(p => !black(p)).length;
    let x = 0;
    const focused = Number(document.activeElement.dataset.pitch);
    container.replaceChildren();
    keys.clear();
    for (const p of pitches) {
      const element = document.createElement("button");
      const name = names[p % 12] + (Math.floor(p / 12) - 1);
      element.className = "key" + (black(p) ? " black" : "");
      element.tabIndex = p === 60 ? 0 : -1;
      element.dataset.pitch = p;
      element.setAttribute("aria-label", name);
      if (p % 12 === 0) element.textContent = name;
      if (black(p)) {
        element.style.left = x / count * 100 + "%";
        element.style.width = 62 / count + "%";
      }
      keys.set(p, { x: (x + (black(p) ? 0 : 0.5)) / count, element });
      if (!black(p)) x++;
      container.append(element);
    }
    setOctave(base);
    if (Number.isFinite(focused)) focus(keys.has(focused) ? focused : 60);
    previous = -1;
  }

  function strike(e, key) {
    const pitch = Number(key?.dataset.pitch);
    if (!pitch) return release(e.pointerId);
    if (live.get(e.pointerId)?.pitch === pitch) return;
    // Use each key's own length so the shorter black keys span the full velocity range too.
    const { top, height } = key.getBoundingClientRect();
    const depth = Math.max(0, Math.min(1, (e.clientY - top) / height));
    press(e.pointerId, pitch, Math.round(12 + 112 * depth), e.pointerType !== "mouse");
  }
  container.onpointerdown = e => {
    if (e.button !== 0 || !e.target.dataset.pitch) return;
    e.preventDefault();
    container.setPointerCapture(e.pointerId);
    strike(e, e.target);
    // A first touch may only unlock audio on pointerup. Try on contact
    // too, keeping just the current key per finger until audio is ready.
    if (e.pointerType !== "mouse" && !touchReady) {
      piano.unlockAudio().then(() => {
        touchReady = true;
        for (const held of live.values()) held.start?.();
      }).catch(report);
    }
  };
  container.onpointermove = e => {
    if (!container.hasPointerCapture(e.pointerId)) return;
    strike(e, document.elementFromPoint(e.clientX, e.clientY));
  };
  container.onpointerup = e => live.get(e.pointerId)?.start?.();
  container.onlostpointercapture = e => release(e.pointerId);
  window.addEventListener("blur", releaseAll);
  const details = document.querySelector("dialog");
  document.addEventListener("keydown", e => {
    if (details.open || e.altKey || e.ctrlKey || e.metaKey || e.target.matches("select")) return;
    const pitch = Number(e.target.dataset.pitch);
    if (pitch && ["ArrowLeft", "ArrowRight"].includes(e.key)) {
      e.preventDefault();
      const next = pitch + (e.key === "ArrowLeft" ? -1 : 1);
      if (keys.has(next)) focus(next);
    } else if (pitch && ["Enter", " "].includes(e.key)) {
      e.preventDefault();
      if (!e.repeat) press(e.code, pitch);
    } else if (!e.repeat && e.key.length === 1) {
      const key = e.key.toLowerCase();
      if (key === "z") setOctave(base - 12);
      else if (key === "x") setOctave(base + 12);
      else if (letters.includes(key)) press(e.code, base + letters.indexOf(key));
    }
  });
  document.addEventListener("keyup", e => release(e.code));
  // Repaint the canvas with the new accent even if playback is paused.
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { previous = -1; });
  new ResizeObserver(resize).observe(canvas);
  resize();

  // The bottom edge is the sound time. The roll and keyboard read the
  // same audio clock, so seeking and changing speed keep them aligned.
  return function draw(current, t) {
    const liveKeys = piano.liveKeys;
    for (const held of live.values()) if (held.start) liveKeys.push(held.pitch);
    const signature = liveKeys.join(",");
    if (t === previous && current === piece && signature === previousKeys) return;
    previousKeys = signature;
    if (t < previous || current !== piece) first = 0;
    previous = t;
    piece = current;
    const unit = width / count;
    ctx.clearRect(0, 0, width, height);
    const horizon = 6;
    const scale = height / horizon;
    ctx.fillStyle = style.color;
    const active = new Set(liveKeys);
    const notes = piece?.notes ?? [];
    // Draw the keystrokes. Pedal resonance can outlast several strikes of the same key.
    while (first < notes.length && (notes[first].keyUp ?? notes[first].stop) <= t) first++;
    for (let i = first; i < notes.length; i++) {
      const n = notes[i];
      if (n.start > t + horizon) break;
      const key = keys.get(n.pitch);
      const release = n.keyUp ?? n.stop;
      if (!key || release <= t) continue;
      const on = n.start <= t && piano.state === "playing";
      if (on) active.add(n.pitch);
      const w = unit * (black(n.pitch) ? 0.53 : 0.78);
      const h = Math.max(4, (release - n.start) * scale - 1);
      const bottom = height - (n.start - t) * scale;
      ctx.globalAlpha = on ? 1 : 0.35 + n.velocity / 200;
      ctx.fillRect(key.x * width - w / 2, bottom - h, w, h);
    }
    ctx.globalAlpha = 1;
    for (const [p, key] of keys) {
      key.element.classList.toggle("active", active.has(p));
    }
  };
}
