import assert from "node:assert/strict";

export async function testPedals(page, moduleCode) {
  // Play the same strike on a real, deterministic Web Audio timeline. All
  // notes begin within the scheduler's first lookahead window.
  const levels = await page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    const { Piano } = await import(url);
    URL.revokeObjectURL(url);
    const original = window.AudioContext;
    const rate = 48000;
    let ctx;
    window.AudioContext = class {
      constructor() {
        ctx = new OfflineAudioContext(2, 2 * rate, rate);
        ctx.resume = ctx.close = async () => {};
        return ctx;
      }
    };
    // Check the damper signal independently of the hall. Seeking cannot
    // reconstruct reflections from strikes before the playhead.
    const { bank } = window.pianoBank;
    const samples = { ...window.pianoBank, bank: { "60-9": bank["60-9"], "60-11": bank["60-11"] } };
    async function strike(pedals, start = 0, reverb = 0) {
      const piano = new Piano({ samples, reverb });
      await piano.preload();
      piano.setPiece({
        duration: 1.75,
        notes: [{ pitch: 60, velocity: 80, start: 0, stop: 0.2 }],
        pedals: pedals.map(([pedal, value, time = 0]) => ({ pedal, value, time })),
      });
      piano.currentTime = start;
      await piano.play();
      const audio = await ctx.startRendering();
      await piano.dispose();
      const data = audio.getChannelData(0);
      const rms = a => {
        const window = data.slice(Math.round((a + 0.035 - start) * rate),
          Math.round((a + 0.155 - start) * rate));
        return Math.sqrt(window.reduce((sum, x) => sum + x * x, 0) / window.length);
      };
      return { attack: rms(start + 0.025), ring: rms(0.79), tail: rms(1.36) };
    }
    try {
      const moving = [["sustain", 64], ["sustain", 127, 0.5], ["sustain", 0, 1.05]];
      return {
        hall: await strike([], 0, 1),
        hallHalf: await strike([], 0, 0.5),
        hallCaptured: await strike([["sostenuto", 127, 0.1]], 0, 1),
        dry: await strike([]),
        low: await strike([["sustain", 32]]),
        half: await strike([["sustain", 64]]),
        full: await strike([["sustain", 127]]),
        soft: await strike([["soft", 127]]),
        captured: await strike([["sostenuto", 127, 0.1]]),
        missed: await strike([["sostenuto", 127, 0]]),
        moving: await strike(moving),
        seek: await strike(moving, 0.68),
      };
    } finally {
      window.AudioContext = original;
    }
  }, moduleCode);
  const { dry, low, half, full, soft, captured, missed, moving, seek } = levels;
  console.log("Pedal test RMS", Object.fromEntries(Object.entries(levels)
    .map(([name, v]) => [name, [v.attack, v.ring, v.tail].map(n => n.toFixed(6))])));
  assert.ok(levels.hall.ring > dry.ring && levels.hall.ring > levels.hallHalf.ring);
  assert.ok(levels.hallCaptured.ring > 3 * levels.hall.ring);
  assert.ok(levels.hall.tail < levels.hall.ring * 0.15);
  assert.ok(dry.ring < low.ring && low.ring < half.ring && half.ring < full.ring);
  assert.ok(soft.attack < dry.attack);
  assert.ok(captured.ring > 10 * missed.ring);
  assert.ok(moving.ring > half.ring && moving.ring < full.ring);
  assert.ok(Math.abs(seek.ring / moving.ring - 1) < 0.1, "seeking must retain energy lost to damping");
  assert.ok(moving.tail < moving.ring * 0.2);

  // No device or user permission is needed for this simulated Web MIDI port.
  await page.evaluate(() => {
    const input = Object.assign(new EventTarget(), { id: "1", name: "Test keyboard", state: "disconnected" });
    const access = { inputs: new Map([[input.id, input]]) };
    window.send = (...data) => input.dispatchEvent(Object.assign(new Event("midimessage"), { data }));
    window.setPort = state => {
      input.state = state;
      input.dispatchEvent(new Event("statechange"));
      access.onstatechange();
    };
    let denied = true;
    Object.defineProperty(navigator, "requestMIDIAccess", {
      value: async () => {
        if (!denied) return access;
        denied = false;
        throw new DOMException("Denied", "NotAllowedError");
      },
    });
  });
  const height = await page.locator("main").evaluate(el => el.offsetHeight);
  const status = page.locator("#details #midi-status");
  await page.keyboard.press("?");
  await page.click("#connect");
  await page.getByText(/Allow MIDI access/).waitFor();
  await page.click("#connect");
  await page.getByText("No keyboard connected").waitFor();
  assert.ok(await status.isVisible());
  assert.equal(await page.isVisible("#error"), false);
  assert.equal(await page.locator("main").evaluate(el => el.offsetHeight), height);
  await page.evaluate(() => window.setPort("connected"));
  await page.waitForSelector("#inputs");
  assert.equal(await status.textContent(), "");
  await page.selectOption("#inputs", "1");
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    window.send(0x90, 60, 80);
    window.send(0xb0, 66, 127);
    window.send(0x80, 60, 0);
  });
  await page.waitForFunction(() => window.amplitude() > 0.005);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.amplitude() < 0.0001);
  await page.evaluate(() => window.send(0x90, 60, 80));
  await page.waitForSelector('.key.active[data-pitch="60"]');
  await page.waitForFunction(() => window.amplitude() > 0.005);
  await page.evaluate(() => window.setPort("disconnected"));
  await page.waitForSelector('.key.active[data-pitch="60"]', { state: "detached" });
  await page.waitForFunction(() => window.amplitude() < 0.0001);
  assert.equal(await page.isVisible("#error"), false);
  await page.keyboard.press("?");
  assert.equal(await page.isVisible("#connect"), true);
  assert.equal(await status.innerText(), "No keyboard connected");
  await page.keyboard.press("Escape");
}
