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
  assert.equal(await page.evaluate(() => window.decoded), 3, "Decode both available notes and the hall before the next chunk");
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
  const before = await page.evaluate(() => window.decodes);
  await page.keyboard.down("a");
  await page.waitForFunction(() => window.amplitude?.() > 0.005);
  await page.keyboard.up("a");
  await page.setInputFiles("#file", file);
  await page.click("#play");
  await page.waitForFunction(() => Number(document.querySelector("#seek").value) > 0.3 && window.amplitude() > 0.005);
  assert.equal(await page.evaluate(() => window.decodes), before);
  assert.ok(await page.evaluate(() => window.strikes.every(buffer => !buffer)));
  await page.getByRole("radio", { name: "Samples" }).check();
  await page.waitForFunction(() => window.strikes.at(-1) && window.amplitude() > 0.005);
  assert.equal(await page.getAttribute("#play", "aria-label"), "Pause");
  await page.click("#play");

  // The library works without a samples URL, even from a blob module.
  await page.getByRole("radio", { name: "Synth" }).check();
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

export async function testSampleSelection(page, code) {
  // Release one recording at a time and inspect the MP3 behind each new strike.
  const result = await page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    const { Piano } = await import(url);
    URL.revokeObjectURL(url);
    const demoOutput = window.amplitude;
    const { bank, files } = window.pianoBank;
    const ids = ["60-9", "72-11", "78-9", "72-7", "75-9"];
    const pending = new Map(ids.map(id => [id, Promise.withResolvers()]));
    const requests = [];
    const samples = {
      bank: Object.fromEntries(ids.map(id => [id, bank[id]])), files: {},
      waitForSample(id) {
        requests.push(id);
        return pending.get(id).promise;
      },
    };
    const piano = new Piano({ samples, reverb: 0 });
    const sources = [];
    const strike = async (pitch, velocity = 68) => {
      const release = await piano.noteOn(pitch, velocity);
      release();
      sources.push(window.recordingId(window.strikes.at(-1)));
    };
    const deliver = async id => {
      const before = window.decoded;
      pending.get(id).resolve(files[id]);
      const deadline = performance.now() + 3000;
      while (window.decoded === before) {
        if (performance.now() > deadline) throw Error("Timed out decoding " + id);
        await new Promise(requestAnimationFrame);
      }
    };
    try {
      piano.setPedal("sustain", 127);
      await strike(74);
      const initial = [...requests];
      const count = window.strikes.length;
      await deliver("60-9");
      await new Promise(done => setTimeout(done, 180));
      if (count !== window.strikes.length || window.amplitude() <= 0.005) throw Error("Lost or restarted a held note");
      piano.setPedal("sustain", 0);
      await strike(74);
      // A seek must keep playing while the preferred recording is pending.
      await piano.play({ duration: 20, notes: [{ pitch: 74, velocity: 68, start: 15, stop: 16 }] });
      piano.currentTime = 15;
      if (piano.state !== "playing" || !window.strikes.at(-1)) throw Error("Seek failed to borrow a recording");
      piano.stop();
      await deliver("72-11");
      await deliver("78-9");
      await strike(74);
      await strike(75);
      await deliver("72-7");
      await strike(74);
      await strike(74, 76);
      piano.setPedal("soft", 127);
      await strike(74, 80);
      piano.setPedal("soft", 0);
      await deliver("75-9");
      await piano.preload();
      await strike(74);
      return { initial, requests, sources };
    } finally {
      await piano.dispose();
      window.amplitude = demoOutput;
    }
  }, code);
  assert.deepEqual(result.initial, ["60-9"]);
  assert.deepEqual(result.requests, ["60-9", "72-11", "78-9", "72-7", "75-9"]);
  assert.deepEqual(result.sources, ["synth", "60-9", "72-11", "78-9", "72-7", "72-11", "72-7", "75-9"]);
}
