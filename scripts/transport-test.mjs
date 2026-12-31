import assert from "node:assert/strict";

// Interrupt the same held chord on the audio clock. The next loud attack
// falls inside the short input fade, already scheduled on the audio thread.
export async function testTransport(page, moduleCode) {
  const levels = await page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    const { Piano } = await import(url);
    URL.revokeObjectURL(url);
    const original = window.AudioContext;
    const rate = 48000;
    let ctx;
    window.AudioContext = class {
      constructor() {
        ctx = new OfflineAudioContext(2, rate * 3, rate);
        ctx.resume = ctx.close = async () => {};
        return ctx;
      }
    };
    // Only include the registers used in these offline renders.
    const bank = Object.fromEntries(Object.entries(window.pianoBank.bank)
      .filter(([id]) => [36, 39, 45, 48, 60, 63, 72, 75, 81, 84].includes(Number(id.split("-")[0]))));
    const samples = { ...window.pianoBank, bank };
    // Follow a loud chord with quiet notes so normalization tries to boost it.
    async function chord(volume, normalize, gain) {
      const piano = new Piano({ samples, reverb: 0.5, volume, normalize });
      await piano.preload();
      const pitches = [37, 40, 44, 49, 73, 76, 80, 85];
      const velocities = [94, 89, 90, 98, 105, 108, 106, 112];
      const notes = pitches.map((pitch, i) => ({ pitch, velocity: velocities[i], start: 0, stop: 0.5 }));
      // Keep these outside the three-second render so only the chord sounds.
      for (let i = 4; i < 84; i++) notes.push({ pitch: 60, velocity: 35, start: i, stop: i + 0.2 });
      const piece = { duration: 84, notes };
      // A manual level belongs only to the piece that requested it.
      piano.setPiece(piece, { gain: 0 });
      piano.setPiece(piece, { gain });
      await piano.play();
      const audio = await ctx.startRendering();
      await piano.dispose();
      return audio;
    }
    async function headroom(normalize, gain) {
      const full = await chord(1, normalize, gain);
      const half = await chord(0.5, normalize, gain);
      let peak = 0, error = 0;
      for (let channel = 0; channel < 2; channel++) {
        const a = full.getChannelData(channel), b = half.getChannelData(channel);
        for (let i = 0; i < a.length; i++) {
          peak = Math.max(peak, Math.abs(a[i]));
          error = Math.max(error, Math.abs(a[i] - 2 * b[i]));
        }
      }
      const inRange = gain === undefined ? peak > 0.5 && peak < 0.8 : peak > 0.8 && peak < 0.95;
      if (!(inRange && error < 1e-5)) {
        throw Error(`Check chord headroom at full volume (peak ${peak}, linearity error ${error})`);
      }
    }
    // Compare the same held note against a dry reference. Only the middle
    // of the performance should change when the hall is turned on and off.
    async function heldNote(live, adjust) {
      const piano = new Piano({ samples, reverb: 0 });
      await piano.preload();
      if (live) await piano.noteOn(60, 82);
      else {
        piano.setPiece({ duration: 3, notes: [{ pitch: 60, velocity: 82, start: 0, stop: 3 }] });
        await piano.play();
      }
      const on = ctx.suspend(0.25), off = ctx.suspend(1);
      const rendered = ctx.startRendering();
      await on;
      if (adjust) { piano.reverb = 1; await piano.preload(); }
      await OfflineAudioContext.prototype.resume.call(ctx);
      await off;
      if (adjust) piano.reverb = 0;
      await OfflineAudioContext.prototype.resume.call(ctx);
      const audio = await rendered;
      await piano.dispose();
      return audio.getChannelData(0);
    }
    async function checkReverb(live) {
      const dry = await heldNote(live, false), changed = await heldNote(live, true);
      const difference = (start, end) => {
        let peak = 0;
        for (let i = start * rate; i < end * rate; i++) peak = Math.max(peak, Math.abs(changed[i] - dry[i]));
        return peak;
      };
      if (difference(0, 0.2) > 1e-6 || difference(0.4, 1) < 0.001 || difference(1.2, 2) > 1e-6) {
        throw Error("Reverb did not follow the control during " + (live ? "live playing" : "playback"));
      }
    }
    async function render(action, { reverb = 1, queued = false, velocity = 82, normalize = false } = {}) {
      const piano = new Piano({ samples, reverb, normalize });
      await piano.preload();
      const notes = [48, 60, 64].map(pitch => ({ pitch, velocity, start: 0, stop: 1.4 }));
      if (queued) notes.push({ pitch: 72, velocity: 120, start: 0.21, stop: 1 });
      piano.setPiece({ duration: 4, notes });
      await piano.play();
      const paused = ctx.suspend(0.24);
      const result = ctx.startRendering();
      await paused;
      const at = piano.currentTime;
      if (action === "seek") piano.currentTime = 2;
      else {
        if (action === "stop") piano.stop();
        else piano.pause();
        if (piano.state !== (action === "stop" ? "stopped" : "paused") || piano.currentTime !== (action === "stop" ? 0 : at)) {
          throw Error("Incorrect playhead after " + action);
        }
        if (action === "resume") await piano.play();
      }
      await OfflineAudioContext.prototype.resume.call(ctx);
      const audio = await result;
      await piano.dispose();
      const rms = time => {
        const x = audio.getChannelData(0).subarray(Math.round(time * rate), Math.round((time + 0.1) * rate));
        return Math.sqrt(x.reduce((sum, v) => sum + v * v, 0) / x.length);
      };
      return { before: rms(0.1), early: rms(0.36), late: rms(1.05), end: rms(2.6) };
    }
    try {
      await checkReverb(false);
      await checkReverb(true);
      await headroom(false);
      await headroom(true);
      // This chord peaks at 0.87 with the manual gain, just below the limiter.
      await headroom(true, 0.8);
      return {
        pause: await render("pause"),
        stop: await render("stop", { queued: true }),
        dry: await render("pause", { reverb: 0 }),
        seek: await render("seek"),
        resume: await render("resume"),
        quiet: await render("pause", { velocity: 35 }),
        raised: await render("pause", { velocity: 35, normalize: true }),
        forte: await render("pause", { velocity: 96 }),
        unchanged: await render("pause", { velocity: 96, normalize: true }),
      };
    } finally {
      window.AudioContext = original;
    }
  }, moduleCode);
  console.log("Transport test RMS", Object.fromEntries(Object.entries(levels)
    .map(([name, v]) => [name, [v.before, v.early, v.late, v.end].map(n => n.toFixed(6))])));
  for (const test of [levels.pause, levels.stop]) {
    assert.ok(test.before > 0.01 && test.early > 0.001, "hall must still be audible after interruption");
    assert.ok(test.late > 0.00001 && test.late < test.early / 3, "reflections must decay");
    assert.ok(test.end < 0.000001, "the hall must return to silence");
  }
  assert.ok(Math.abs(levels.stop.early / levels.pause.early - 1) < 0.00001, "queued attack leaked into the hall");
  assert.ok(levels.dry.early < 0.000001 && levels.seek.early < 0.000001);
  assert.ok(levels.resume.early > levels.pause.early * 2, "resume must restore held notes");
  const boost = 20 * Math.log10(levels.raised.before / levels.quiet.before);
  assert.ok(Math.abs(boost - 10) < 0.01, "quiet playback gain is capped at 10 dB");
  const loudBoost = 20 * Math.log10(levels.unchanged.before / levels.forte.before);
  assert.ok(Math.abs(loudBoost) < 0.01, "loud pieces keep their original gain");
}
