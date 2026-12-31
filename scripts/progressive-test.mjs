import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Withhold every recording, then let middle C cover all four notes while
// the second required recording is still in flight.
export async function testProgressiveDemo(page, file) {
  const html = await readFile("build/demo.html", "utf8");
  const opening = html.indexOf("<script>addSamples(");
  const selected = html.indexOf("<script>addSamples(", html.indexOf('"60-9":"', opening));
  assert.ok(opening > 0 && selected > opening);
  await page.goto("about:blank");
  await page.evaluate(part => {
    document.open();
    // Model a viewer that stops providing animation frames and batches timers.
    const interval = window.setInterval;
    window.setInterval = (callback, ms) => interval(callback, Math.max(1000, ms));
    window.requestAnimationFrame = () => 0;
    const recorded = new WeakSet();
    const decode = AudioContext.prototype.decodeAudioData;
    AudioContext.prototype.decodeAudioData = async function (bytes) {
      const buffer = await decode.call(this, bytes);
      recorded.add(buffer);
      return buffer;
    };
    const start = AudioBufferSourceNode.prototype.start;
    const stop = AudioBufferSourceNode.prototype.stop;
    const queued = new WeakMap();
    window.attacks = [];
    AudioBufferSourceNode.prototype.start = function (when, ...args) {
      if (this.loop) {
        const attack = { when, recorded: recorded.has(this.buffer), rate: this.playbackRate.value };
        queued.set(this, attack);
        window.attacks.push(attack);
      }
      return start.call(this, when, ...args);
    };
    AudioBufferSourceNode.prototype.stop = function (when) {
      const attack = queued.get(this);
      if (attack && when <= attack.when && this.context.currentTime < attack.when) attack.canceled = true;
      return stop.call(this, when);
    };
    document.write(part);
  }, html.slice(0, opening));
  await page.waitForSelector("#keys button");
  await page.keyboard.down("a");
  await page.waitForFunction(() => window.amplitude?.() > 0.005, null, { polling: 20 });
  assert.equal(await page.evaluate(() => window.decodes), 0);
  await page.keyboard.up("a");
  await page.evaluate(() => { window.attacks.length = 0; });
  await page.setInputFiles("#file", file);
  await page.click("#play");
  await page.waitForSelector('#play[aria-label="Pause"]');
  const playingAt = seconds => page.waitForFunction(t =>
    Number(document.querySelector("#seek").value) > t && window.amplitude() > 0.005,
    seconds, { polling: 50 });
  await playingAt(2);
  assert.equal(await page.evaluate(() => window.decodes), 0);
  await page.evaluate(part => document.write(part), html.slice(opening, selected));
  await playingAt(5);
  assert.equal(await page.evaluate(() => document.readyState), "loading");
  const attacks = await page.evaluate(() => window.attacks.filter(a => !a.canceled));
  assert.ok(attacks.length > 35);
  assert.equal(attacks[0].recorded, false);
  const first = attacks.findIndex(a => a.recorded);
  assert.ok(first > 0 && first < attacks.length - 8);
  for (let i = 1; i < attacks.length; i++) {
    const interval = attacks[i].when - attacks[i - 1].when;
    assert.ok(Math.abs(interval - 0.125) < 0.001, "Missed or doubled attack during handoff");
    if (i >= first) {
      assert.ok(attacks[i].recorded, "Never return to synthesis after the first recording");
      assert.ok(Math.abs(attacks[i].rate - 2 ** ((i % 4) / 12)) < 1e-6, "Wrong pitch from middle C");
    }
  }
  // The switch must replace queued attacks even if their MP3s are cached.
  const sound = page.getByRole("radiogroup", { name: "Piano sound" });
  const synth = sound.getByRole("radio", { name: "Synth" });
  const samples = sound.getByRole("radio", { name: "Samples" });
  assert.ok(await samples.isChecked());
  await synth.check();
  assert.ok(!(await samples.isChecked()));
  assert.equal(await page.evaluate(() => window.attacks.at(-1).recorded), false);
  await synth.press("ArrowLeft");
  assert.ok(await samples.isChecked());
  assert.equal(await page.evaluate(() => window.attacks.at(-1).recorded), true);
  // A cold seek must also work before the rest of the document arrives.
  await page.evaluate(() => {
    const input = document.querySelector("#seek");
    input.value = 34;
    input.dispatchEvent(new Event("change"));
  });
  await playingAt(34.1);
  await page.evaluate(rest => { document.write(rest); document.close(); }, html.slice(selected));
  await playingAt(35);
  assert.equal(await page.isVisible("#error"), false);
  console.log("Live keys, synthetic playback, recorded handoff and seeking passed with throttled timers.");
}

export async function testSynthOnly(page, file, moduleCode) {
  await page.getByRole("radio", { name: "Synth" }).check();
  await page.keyboard.down("a");
  await page.waitForFunction(() => window.amplitude?.() > 0.005);
  await page.keyboard.up("a");
  await page.setInputFiles("#file", file);
  await page.click("#play");
  await page.waitForFunction(() => Number(document.querySelector("#seek").value) > 0.3 && window.amplitude() > 0.005);
  assert.equal(await page.evaluate(() => window.decodes), 0);
  await page.getByRole("radio", { name: "Samples" }).check();
  await page.waitForFunction(() => window.decodes >= 3 && window.amplitude() > 0.005);
  assert.equal(await page.getAttribute("#play", "aria-label"), "Pause");
  await page.click("#play");

  // The library works without a samples URL, even from a blob module.
  const decodes = await page.evaluate(() => window.decodes);
  await page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    const { Piano } = await import(url);
    URL.revokeObjectURL(url);
    const piano = new Piano({ synthOnly: true });
    await piano.unlockAudio();
    piano.setPiece({ duration: 2, notes: [{ pitch: 60, velocity: 68, start: 0, stop: 2 }] });
    await piano.preload();
    await piano.play();
    window.synthPiano = piano;
  }, moduleCode);
  await page.waitForFunction(() => window.synthPiano.state === "playing" && window.amplitude() > 0.005);
  await page.evaluate(() => window.synthPiano.dispose());
  assert.equal(await page.evaluate(() => window.decodes), decodes);
}

export async function testSampleWindows(page, code) {
  const requests = await page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    const { Piano } = await import(url);
    URL.revokeObjectURL(url);
    const demoOutput = window.amplitude;
    const { bank, files } = window.pianoBank;
    const requested = [];
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const samples = {
      bank, files: {},
      async waitForSample(id) {
        requested.push(id);
        if (id === "72-9") await held;
        return files[id];
      },
    };
    let report;
    const failure = new Promise(resolve => { report = resolve; });
    const piano = new Piano({ samples, reverb: 0, preload: "opening", onError: report });
    const note = (pitch, start, stop) => ({ pitch, velocity: 68, start, stop });
    piano.setPiece({ duration: 20, notes: [
      note(60, 0, 1), note(63, 4, 6), note(66, 5.5, 6), note(69, 8, 9), note(72, 15, 16),
    ] });
    try {
      await piano.preload(1.5);
      const opening = requested.slice();
      piano.loop = { start: 5, end: 9 };
      piano.currentTime = 8.7;
      piano.playbackRate = 2;
      // Cross the loop boundary and include the key held at the left edge.
      await piano.preload(0.5);
      const loop = requested.slice();
      const full = piano.preload();
      const timeout = new Promise((_, reject) => setTimeout(() => reject(Error("Sample load stalled")), 3000));
      await Promise.race([piano.play(), timeout]);
      if (piano.state !== "playing") throw Error("A later sample blocked the opening");
      piano.loop = null;
      piano.currentTime = 15;
      if (piano.state !== "loading") throw Error("Cold seek skipped a pending sample");
      piano.stop();
      release();
      await Promise.race([full, timeout]);
      if (piano.state !== "stopped" || piano.currentTime !== 0) throw Error("Stale playback after stop");
      const loaded = requested.slice();
      // A missing later sample is reported after play() has already resolved.
      samples.waitForSample = async () => undefined;
      piano.setPiece({ duration: 21, notes: [note(60, 0, 1), note(75, 20, 21)] });
      await piano.play();
      piano.currentTime = 20;
      const error = await Promise.race([failure, timeout]);
      if (piano.state !== "paused" || piano.currentTime !== 20) throw Error("Lost position on error");
      return { opening, loop, loaded, error: error.message };
    } finally {
      release();
      await piano.dispose();
      window.amplitude = demoOutput;
    }
  }, code);
  assert.deepEqual(requests.opening, ["60-9"]);
  assert.deepEqual(requests.loop, ["60-9", "69-9", "63-9", "66-9"]);
  assert.deepEqual(requests.loaded, [...requests.loop, "72-9"]);
  assert.match(requests.error, /Missing piano asset: 75-9.mp3/);

  // A missing MP3 can recover while the live pedal is holding its fallback.
  // Only a fresh strike should use the recovered recording.
  const recovery = await page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    const { Piano } = await import(url);
    URL.revokeObjectURL(url);
    const demoOutput = window.amplitude;
    const { bank, files } = window.pianoBank;
    const samples = { bank, files: {} };
    const piano = new Piano({ samples, reverb: 0 });
    const start = AudioBufferSourceNode.prototype.start;
    const attacks = [];
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.loop) attacks.push(this.buffer.sampleRate === this.context.sampleRate);
      return start.apply(this, args);
    };
    try {
      piano.setPiece({ duration: 2, notes: [{ pitch: 60, velocity: 68, start: 0, stop: 2 }] });
      piano.setPedal("sustain", 127);
      const release = await piano.noteOn(60, 68);
      release();
      const error = await piano.preload().then(() => "", e => e.message);
      samples.files["60-9"] = files["60-9"];
      await piano.preload();
      await new Promise(done => setTimeout(done, 180));
      const held = window.amplitude();
      piano.setPedal("sustain", 0);
      await piano.play();
      return { attacks, held, error };
    } finally {
      AudioBufferSourceNode.prototype.start = start;
      await piano.dispose();
      window.amplitude = demoOutput;
    }
  }, code);
  assert.match(recovery.error, /Missing piano asset: 60-9.mp3/);
  assert.ok(recovery.held > 0.005, "The sustained synth note must keep ringing");
  assert.deepEqual(recovery.attacks, [false, true]);

  // Hold back 63-9 while other roots and velocity layers become available.
  // Identify the actual decoded buffers used for each live strike.
  const matches = await page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    const { Piano } = await import(url);
    URL.revokeObjectURL(url);
    const demoOutput = window.amplitude;
    const { bank, files } = window.pianoBank;
    let deliver;
    const pending = new Promise(done => { deliver = done; });
    const requests = [];
    const samples = { bank, files: {}, waitForSample(id) {
      requests.push(id);
      return id === "63-9" ? pending : files[id];
    } };
    const piano = new Piano({ samples, reverb: 0 });
    const start = AudioBufferSourceNode.prototype.start;
    const names = new Map(), strikes = [];
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.loop) strikes.push({ buffer: this.buffer, rate: this.playbackRate.value });
      return start.apply(this, args);
    };
    const select = (pitch, velocity) =>
      piano.setPiece({ duration: 1, notes: [{ pitch, velocity, start: 0, stop: 1 }] });
    const strike = async (pitch, velocity) => {
      const release = await piano.noteOn(pitch, velocity);
      release();
      return strikes.at(-1);
    };
    const load = async (pitch, velocity, id) => {
      select(pitch, velocity);
      await piano.preload();
      const { buffer } = await strike(pitch, velocity);
      names.set(buffer, id);
    };
    try {
      const cold = await strike(62, 68);
      await load(60, 84, "60-11");
      await load(66, 68, "66-9");
      const nearest = await strike(62, 68);
      const sameDistance = await strike(63, 68);
      await load(60, 52, "60-7");
      const tie = await strike(62, 68);
      const louder = await strike(62, 76);
      piano.setPedal("soft", 127);
      const softer = await strike(62, 80);
      piano.setPedal("soft", 0);
      select(62, 68);
      const release = await piano.noteOn(62, 68);
      const count = strikes.length;
      deliver(files["63-9"]);
      await piano.preload();
      if (strikes.length !== count) throw Error("A new recording retriggered a held note");
      release();
      await load(63, 68, "63-9");
      const exact = await strike(62, 68);
      return {
        sources: [cold, nearest, sameDistance, tie, louder, softer, exact]
          .map(({ buffer }) => names.get(buffer) ?? "synth"),
        rates: [nearest.rate, sameDistance.rate, exact.rate], requests,
      };
    } finally {
      AudioBufferSourceNode.prototype.start = start;
      await piano.dispose();
      window.amplitude = demoOutput;
    }
  }, code);
  assert.deepEqual(matches.sources, ["synth", "60-11", "66-9", "60-7", "60-11", "60-7", "63-9"]);
  assert.deepEqual(matches.requests, ["63-9", "60-11", "66-9", "60-7"]);
  assert.deepEqual(matches.rates.map(rate => Math.round(1200 * Math.log2(rate))), [200, -300, -100]);
}
