import { testTransport } from "./transport-test.mjs";
import { testProgressiveDemo, testSampleSelection, testSynthOnly } from "./progressive-test.mjs";
import { testPedals } from "./pedal-test.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { writeMidi } from "midi-file";

const browser = await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" });
try {
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 1440, height: 900 }, colorScheme: "light" });
  page.setDefaultTimeout(10_000);
  await page.context().setOffline(true);
  const errors = [];
  page.on("pageerror", error => { errors.push(error.message); console.error(error); });
  page.on("request", request => {
    if (request.url().startsWith("http")) errors.push("Network request: " + request.url());
  });
  // Tap the final output, so a moving playhead alone cannot pass the test.
  await page.addInitScript(() => {
    const decode = AudioContext.prototype.decodeAudioData;
    window.decodes = 0;
    window.decoded = 0;
    window.strikes = [];
    const recordings = new WeakMap();
    window.recordingId = bytes => {
      if (!bytes) return "synth";
      const encoded = btoa(String.fromCharCode(...new Uint8Array(bytes)));
      const { files } = window.pianoBank;
      return Object.keys(files).find(id => files[id] === encoded);
    };
    AudioContext.prototype.decodeAudioData = async function (...args) {
      window.decodes++;
      const bytes = args[0].slice(0);
      const buffer = await decode.apply(this, args);
      recordings.set(buffer, bytes);
      window.decoded++;
      return buffer;
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.loop) window.strikes.push(recordings.get(this.buffer));
      return start.apply(this, args);
    };
    const create = AudioContext.prototype.createWaveShaper;
    AudioContext.prototype.createWaveShaper = function () {
      const output = create.call(this);
      const analyser = this.createAnalyser();
      output.connect(analyser);
      const data = new Float32Array(analyser.fftSize);
      window.amplitude = () => {
        analyser.getFloatTimeDomainData(data);
        return Math.max(...data.map(Math.abs));
      };
      return output;
    };
  });
  // A locator or page.evaluate() can grant user activation before the first
  // touch, masking browsers that block Web Audio until the finger lifts.
  await page.goto(pathToFileURL("build/demo.html").href);
  const cdp = await page.context().newCDPSession(page);
  const { result } = await cdp.send("Runtime.evaluate", {
    expression: `(async () => {
      // Wait for the first recording without granting user activation.
      while (!window.decoded && performance.now() < 5000) await new Promise(requestAnimationFrame);
      const { x, y, width, height } = document.querySelector('.key[data-pitch="60"]').getBoundingClientRect();
      return [navigator.userActivation.hasBeenActive, x + width / 2, y + height / 2];
    })()`,
    returnByValue: true,
    awaitPromise: true,
    userGesture: false,
  });
  const [active, x, y] = result.value;
  assert.equal(active, false);
  await page.touchscreen.tap(x, y);
  await page.waitForFunction(() => window.amplitude?.() > 0.005, null, { timeout: 2500 });
  await page.waitForSelector(".key.active", { state: "detached" });
  assert.equal(await page.evaluate(() => window.recordingId(window.strikes[0])), "60-9", "First tap should play middle C");
  await cdp.detach();

  // Regular attacks make a gap in first playback easy to detect.
  const track = [];
  for (let i = 0; i < 320; i++) {
    const noteNumber = 60 + i % 4;
    track.push(
      { deltaTime: 0, type: "noteOn", channel: 0, noteNumber, velocity: 72 },
      { deltaTime: 24, type: "noteOff", channel: 0, noteNumber, velocity: 0 },
    );
  }
  track.push({ deltaTime: 0, type: "endOfTrack" });
  const file = {
    name: "Test.mid", mimeType: "audio/midi",
    buffer: Buffer.from(writeMidi({ header: { format: 0, ticksPerBeat: 96, numTracks: 1 }, tracks: [track] })),
  };
  await testProgressiveDemo(page, file);
  await page.goto(pathToFileURL("build/demo.html").href);
  await page.waitForSelector("#keys button");
  async function checkControlAlignment() {
    const offsets = await page.evaluate(() => {
      const bounds = selector => document.querySelector(selector).getBoundingClientRect();
      const center = selector => {
        const { x, width } = bounds(selector);
        return x + width / 2;
      };
      const mid = center("main");
      return {
        heading: center("h1") - mid,
        github: bounds(".repo").right - bounds("main").right,
        sound: bounds("#sound").right - bounds("#volume").right,
        roll: bounds("canvas").top - bounds(".toolbar").bottom,
        play: center("#play") - mid,
        skips: (center("#back") + center("#forward")) / 2 - mid,
        sides: (center("#loop") + center("#mute")) / 2 - mid,
        left: bounds("#rate").left - bounds("#time").left,
        right: bounds("#volume").right - bounds("#duration").right,
        sliderWidths: bounds("#reverb").width - bounds("#volume").width,
        overlap: Math.max(0, bounds(".transport").right - bounds(".mix").left),
      };
    });
    for (const [name, offset] of Object.entries(offsets)) {
      assert.ok(Math.abs(offset) < 0.5, `${name} misaligned by ${offset}px`);
    }
  }
  await checkControlAlignment();
  assert.equal(await page.locator(".key").count(), 88);
  assert.equal(await page.textContent("body > header h1"), "Tiny Grand");
  const header = page.getByRole("banner");
  assert.equal(await header.locator("p").first().innerText(), "Play a Steinway Model D in your browser.");
  const intro = await header.innerText();
  assert.match(intro, /5\.74\sMB sample bank pairs 150 stereo recordings from the bitKlavier Grand/);
  assert.match(intro, /convolution reverb from St\. Paul’s Concert Hall/);
  assert.doesNotMatch(intro, /Web MIDI|JavaScript package/);
  const footer = page.locator("main + footer");
  assert.equal(await footer.getByRole("link", { name: "CC BY 4.0" }).getAttribute("href"),
    "https://creativecommons.org/licenses/by/4.0/");
  assert.equal(await footer.locator("h2, section, details").count(), 0);
  assert.doesNotMatch(await footer.innerText(), /Matt Wang|Hyunkook Lee|Web MIDI|JavaScript package/);
  assert.doesNotMatch(await page.innerText("body"), /Connect a keyboard|Add the piano to your site/);
  assert.equal(await page.locator("#more, #options").count(), 0);
  assert.deepEqual((await page.locator(".key").allInnerTexts()).filter(Boolean),
    ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8"]);
  assert.equal(await page.innerText("#choose"), "Play the keys below or drop a MIDI file.");
  assert.equal(await page.locator("#key-hints, #key-map, #octave-hint").count(), 0);
  assert.equal(await header.getByRole("link", { name: "bitKlavier Grand" }).getAttribute("href"),
    "https://bitklavier.com/the-bitklavier-grand/");
  assert.equal(await header.getByRole("link", { name: "St. Paul’s Concert Hall" }).getAttribute("href"),
    "https://github.com/APL-Huddersfield/MAIR-Library-and-Renderer/tree/master/MainArrays/2ch_ORTF");
  assert.equal(await page.locator("main h1").count(), 0);
  assert.equal(await page.isVisible("#name"), false);
  assert.equal(await page.textContent("#duration"), "0:00");
  await page.waitForFunction(() => window.decoded === 151);
  for (const id of ["play", "back", "forward", "loop", "seek", "speed"]) {
    assert.ok(await page.isDisabled("#" + id));
  }
  await page.screenshot({ path: "build/desktop.png", fullPage: true });
  await page.keyboard.press("Space");
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.isVisible("#error"), false);
  const reverb = page.getByRole("slider", { name: "Reverb" });
  const reverbLabel = page.locator('label[for="reverb"]');
  assert.equal(await reverb.getAttribute("aria-valuetext"), "50%");
  await reverb.press("Home");
  assert.equal(await reverbLabel.innerText(), "0%");
  const mapped = page.locator(".key[aria-keyshortcuts]");
  assert.equal(await mapped.count(), 13);
  assert.ok(await mapped.evaluateAll(keys => keys.every(key => getComputedStyle(key, "::before").content === "none")));
  assert.equal(await mapped.first().innerText(), "C4");
  await page.keyboard.down("a");
  await page.waitForSelector(".key.active[data-pitch='60']");
  await page.waitForFunction(() => window.amplitude?.() > 0.005);
  await reverb.press("End");
  assert.equal(await page.evaluate(() => window.decodes), 151);
  assert.equal(await reverb.getAttribute("aria-valuetext"), "100%");
  assert.equal(await reverbLabel.innerText(), "100%");
  // Changing octaves affects new notes without moving a held key.
  await page.keyboard.down("z");
  await page.keyboard.down("z");
  await page.keyboard.up("z");
  assert.equal(await mapped.first().innerText(), "C3");
  assert.equal(await mapped.last().innerText(), "C4");
  assert.ok(await page.isVisible(".key.active[data-pitch='60']"));
  await page.keyboard.down("w");
  await page.waitForSelector(".key.black.active[data-pitch='49']");
  await page.keyboard.up("w");
  await page.keyboard.up("a");
  await page.waitForSelector(".key.active", { state: "detached" });
  await page.keyboard.press("x");
  await page.keyboard.press("x");
  await page.keyboard.down("k");
  await page.waitForSelector(".key.active[data-pitch='84']");
  await page.keyboard.up("k");
  await page.keyboard.press("z");
  assert.equal(await mapped.first().innerText(), "C4");
  await page.getByText("Reverb", { exact: true }).waitFor();
  const upload = buffer => page.setInputFiles("#file", { name: "Local.mid", mimeType: "audio/midi", buffer });
  const playerBounds = () => page.locator("main").evaluate(el =>
    [el.offsetLeft, el.offsetTop, el.offsetWidth, el.offsetHeight]);
  const player = await playerBounds();
  await upload(Buffer.from("bad midi"));
  await page.waitForSelector("#error");
  assert.deepEqual(await playerBounds(), player);
  assert.match(await page.innerText(".roll [role=alert]"), /MIDI/);
  await page.click("#dismiss");
  assert.equal(await page.isVisible("#error"), false);
  assert.ok(await page.isDisabled("#play"));
  const pick = page.waitForEvent("filechooser");
  await page.click("#choose");
  await (await pick).setFiles(file);
  await page.waitForSelector("#play:enabled");
  assert.equal(await page.textContent("#name"), "Test");
  assert.equal(await page.textContent("#duration"), "0:40");
  assert.equal(await page.isVisible("#choose"), false);
  assert.equal(await page.isVisible("#error"), false);
  assert.equal(await page.inputValue("#seek"), "0");
  assert.equal(await page.evaluate(() => window.decodes), 151);
  // Changing appearance must also repaint notes when the playhead is stationary.
  const palette = () => page.evaluate(() => {
    const background = selector => getComputedStyle(document.querySelector(selector)).backgroundColor;
    return {
      surfaces: ["html", "main", ".controls", "dialog"].map(background),
      keys: [".key:not(.black)", ".key.black"].map(background),
      notes: document.querySelector("canvas").getContext("2d").fillStyle,
    };
  });
  const light = await palette();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(color => document.querySelector("canvas").getContext("2d").fillStyle !== color, light.notes);
  const dark = await palette();
  assert.ok(dark.surfaces.every((color, index) => color !== light.surfaces[index]));
  assert.deepEqual(dark.keys, light.keys);
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction(color => document.querySelector("canvas").getContext("2d").fillStyle === color, light.notes);
  assert.equal(await page.inputValue("#seek"), "0");
  await page.click("#play");
  await page.waitForFunction(() => window.amplitude?.() > 0.005);
  await page.waitForSelector(".key.active");
  await page.waitForSelector('#play[aria-label="Pause"]');
  await reverb.press("Home");
  await reverb.fill("0.5");
  assert.equal(await page.getAttribute("#play", "aria-label"), "Pause");
  assert.equal(await page.inputValue("#volume"), "1");
  await page.click("#play");
  await page.waitForSelector('#play[aria-label="Play"]');
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => Number(document.querySelector("#seek").value) >= 5);
  await page.click("#back");
  await page.waitForFunction(() => Number(document.querySelector("#seek").value) < 5);
  await page.click("#loop");
  await page.click("#from");
  await page.click("#forward");
  await page.click("#to");
  await page.waitForFunction(() => document.querySelector("#a").value !== document.querySelector("#b").value);
  await page.click("#clear");
  await page.selectOption("#speed", "0.5");
  assert.equal(await page.textContent("#rate"), "0.5×");
  const volumeSlider = page.getByRole("slider", { name: "Volume" });
  const trackBounds = await volumeSlider.boundingBox();
  await page.mouse.move(trackBounds.x + trackBounds.width / 2, trackBounds.y + trackBounds.height / 2);
  await page.mouse.down();
  assert.equal(await page.innerText("#mute"), "50%");
  await page.mouse.move(trackBounds.x, trackBounds.y + trackBounds.height / 2);
  assert.equal(await page.innerText("#mute"), "0%");
  await page.mouse.up();
  await page.getByText("Muted", { exact: true }).waitFor();
  await page.click("#mute");
  assert.equal(await page.innerText("#mute"), "Volume");
  await page.click("#mute");
  assert.equal(await page.innerText("#mute"), "Muted");
  assert.equal(await page.inputValue("#volume"), "0");
  assert.equal(await reverb.inputValue(), "0.5");
  await page.click("#mute");
  assert.equal(await page.inputValue("#volume"), "1");
  assert.equal(await page.innerText("#mute"), "Volume");
  assert.equal(await page.locator("#about").count(), 0);
  assert.equal(await page.textContent("header h1"), "Tiny Grand");
  assert.equal(await page.getByRole("heading", { name: "Tiny Grand" }).count(), 1);
  const repo = page.getByRole("banner").getByRole("link", { name: "View on GitHub" });
  assert.equal(await repo.getAttribute("href"), "https://github.com/dohyeondk/tiny-grand");
  assert.ok(await repo.locator("svg").isVisible());
  const [notice] = await Promise.all([
    page.waitForEvent("popup"),
    footer.getByRole("link", { name: "Credits and modifications" }).click(),
  ]);
  assert.equal((await notice.innerText("body")).trim(), (await readFile("samples/credits.txt", "utf8")).trim());
  await notice.close();
  const head = await page.innerHTML("head");
  for (const file of ["samples/credits.txt", "LICENSE"]) {
    assert.ok(head.includes((await readFile(file, "utf8")).trim()), `Missing notice from ${file}`);
  }
  await page.click("#play");
  await page.waitForFunction(() => window.amplitude() > 0.005);
  await page.waitForSelector(".key.active");
  await upload(Buffer.from("bad midi"));
  await page.waitForSelector("#error");
  assert.equal(await page.textContent("#name"), "Test");
  await upload(Buffer.from(writeMidi({
    header: { format: 0, ticksPerBeat: 96, numTracks: 1 },
    tracks: [[
      { deltaTime: 0, type: "noteOn", channel: 0, noteNumber: 60, velocity: 80 },
      { deltaTime: 192, type: "noteOff", channel: 0, noteNumber: 60, velocity: 0 },
      { deltaTime: 0, type: "endOfTrack" },
    ]],
  })));
  await page.waitForFunction(() => document.querySelector("#name").textContent === "Local");
  assert.equal(await page.getAttribute("#play", "aria-label"), "Play");
  assert.equal(await page.inputValue("#seek"), "0");
  assert.equal(await page.isVisible("#error"), false);
  await page.selectOption("#speed", "1");
  await page.click("#play");
  await page.waitForSelector(".key.active[data-pitch='60']");
  await page.waitForSelector('#play[aria-label="Play"]');
  await page.waitForFunction(() => window.amplitude() < 0.0001);
  await page.keyboard.down("a");
  await page.waitForFunction(() => window.amplitude() > 0.005);
  await page.keyboard.up("a");
  await page.evaluate(bytes => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([new Uint8Array(bytes)], "Dropped.midi"));
    document.dispatchEvent(new DragEvent("drop", { dataTransfer }));
  }, Array.from(file.buffer));
  await page.waitForFunction(() => document.querySelector("#name").textContent === "Dropped");
  assert.equal(await page.inputValue("#seek"), "0");
  for (let i = 0; i < 4; i++) await page.keyboard.press("x");
  assert.equal(await mapped.first().innerText(), "C7");
  assert.equal(await mapped.last().innerText(), "C8");
  await page.setViewportSize({width: 844, height: 390});
  assert.ok(await page.evaluate(() => {
    const intro = document.querySelector("header p:last-child").getBoundingClientRect();
    const player = document.querySelector("main").getBoundingClientRect();
    return intro.bottom <= player.top && player.bottom + scrollY <= innerHeight;
  }), "Keep the introduction above the player and controls visible in landscape");
  await page.setViewportSize({width: 390, height: 844});
  assert.ok(await reverb.isVisible());
  await page.waitForFunction(() => document.querySelectorAll(".key").length === 49);
  assert.equal(await mapped.first().innerText(), "C5");
  assert.equal(await mapped.last().innerText(), "C6");
  for (let i = 0; i < 4; i++) await page.keyboard.press("z");
  assert.equal(await mapped.first().innerText(), "C2");
  assert.equal(await mapped.count(), 13);
  assert.ok(await page.locator("#name").evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.screenshot({ path: "build/mobile.png", fullPage: true });
  await page.selectOption("#speed", "0.75");
  await checkControlAlignment();
  await page.selectOption("#speed", "1");
  assert.equal(await page.locator("#pedals, #pedal-bar, #depth").count(), 0);
  await page.keyboard.press("?");
  await page.waitForSelector("#shortcuts");
  await page.keyboard.press("x");
  assert.equal(await page.innerText("#key-range"), "C2 to C3");
  assert.doesNotMatch(await page.textContent("#shortcuts"), /pedal/i);
  await page.keyboard.press("Escape");
  assert.equal(await page.isVisible("#details"), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  const decoded = await page.evaluate(async () => {
    const ctx = new OfflineAudioContext(2, 1, 48000);
    const { bank, files } = window.pianoBank;
    const ripple = [];
    for (const [id, encoded] of Object.entries(files)) {
      const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      const sound = await ctx.decodeAudioData(bytes.buffer);
      if (sound.numberOfChannels !== 2 || sound.duration < bank[id].end) throw Error("Bad sample " + id);
      // Measure slow pulses within the flattened loop, before the player
      // reapplies the natural decay. Check the actual browser decoder.
      const { start, end } = bank[id];
      const levels = [];
      const left = sound.getChannelData(0), right = sound.getChannelData(1);
      const step = Math.round(0.075 * sound.sampleRate);
      const stop = Math.round(end * sound.sampleRate);
      for (let i = Math.round(start * sound.sampleRate); i + step <= stop; i += step) {
        let power = 0;
        for (let j = i; j < i + step; j++) power += left[j] ** 2 + right[j] ** 2;
        levels.push(10 * Math.log10(power / step));
      }
      ripple.push(Math.max(...levels) - Math.min(...levels));
    }
    return ripple.sort((a, b) => a - b);
  });
  assert.equal(decoded.length, 150);
  assert.ok(decoded.every(Number.isFinite));
  const median = decoded[Math.floor(decoded.length / 2)], p95 = decoded[Math.floor(decoded.length * .95)];
  console.log("Loop level range in dB · median", median.toFixed(2), "p95", p95.toFixed(2));
  assert.ok(median < 1 && p95 < 4, "Check the sustained loops for periodic swells");
  const hall = await readFile("samples/st-pauls.flac");
  assert.ok(hall.length < 80_000);
  assert.equal(await page.evaluate(() => window.pianoBank.hall), hall.toString("base64"));
  // Exercise the public API independently from the demo's controls.
  const moduleCode = await readFile("dist/index.js", "utf8");
  await testSampleSelection(page, moduleCode);
  await testPedals(page, moduleCode);
  await testTransport(page, moduleCode);
  const midi = writeMidi({
    header: { format: 0, ticksPerBeat: 480, numTracks: 1 },
    tracks: [[
      { deltaTime: 0, type: "noteOn", channel: 0, noteNumber: 62, velocity: 75 },
      { deltaTime: 1920, type: "noteOff", channel: 0, noteNumber: 62, velocity: 0 },
    ]],
  });
  await page.evaluate(async moduleCode => {
    const url = URL.createObjectURL(new Blob([moduleCode], { type: "text/javascript" }));
    const { Piano } = await import(url);
    URL.revokeObjectURL(url);
    const piano = new Piano({ samples: window.pianoBank });
    await piano.playNote(60);
    if (piano.liveKeys[0] !== 60 || piano.state !== "stopped") throw Error("Expected a live middle C");
    window.testPiano = piano;
  }, moduleCode);
  await page.waitForFunction(() => window.amplitude() > 0.001 && window.testPiano.liveKeys.length === 1);
  await page.waitForFunction(() => window.testPiano.liveKeys.length === 0);
  await page.evaluate(async midi => {
    const piano = window.testPiano;
    const bytes = new Uint8Array(midi);
    const file = new File([bytes], "test.mid");
    const fileUrl = URL.createObjectURL(file);
    try {
      for (const source of [file, fileUrl, new URL(fileUrl), bytes.buffer, bytes]) {
        const started = piano.play(source);
        if (piano.state !== "loading") throw Error("Expected pending playback");
        await started;
        if (piano.duration !== 2 || piano.state !== "playing") throw Error("MIDI transport failed");
      }
    } finally {
      URL.revokeObjectURL(fileUrl);
    }
    piano.loop = { start: 0.5, end: 0.75 };
    piano.playbackRate = 1.5;
    window.releaseHeld = await piano.noteOn(64);
    await piano.playNote(64, { duration: 0.1, velocity: 90 });
    if (piano.liveKeys.length !== 2) throw Error("Expected two independent strikes");
  }, midi);
  await page.waitForFunction(() => window.testPiano.liveKeys.length === 1);
  await page.evaluate(() => {
    window.releaseHeld();
    if (window.testPiano.liveKeys.length || window.testPiano.state !== "playing") {
      throw Error("Timed note interfered with held key or track");
    }
  });
  await page.waitForFunction(() => {
    const t = window.testPiano.currentTime;
    if (t < 0.5 || t >= 0.75) throw Error("Loop out of bounds");
    const previous = window.lastTime;
    window.lastTime = t;
    return previous > t && window.amplitude() > 0.001;
  });
  await page.evaluate(async () => {
    const piano = window.testPiano;
    piano.pause();
    piano.loop = null;
    piano.currentTime = 1.5;
    await piano.play();
    if (piano.currentTime < 1.5 || piano.state !== "playing") throw Error("Resume failed");
    piano.loop = { start: 1 };
    await piano.play({ duration: 0.3, notes: [{ pitch: 60, velocity: 72, start: 0, stop: 0.2 }] });
    if (piano.loop || piano.duration !== 0.3) throw Error("New piece inherited the previous loop");
  });
  await page.waitForFunction(() => window.testPiano.state === "ended");
  await page.evaluate(async () => {
    const piano = window.testPiano;
    await piano.play();
    if (piano.state !== "playing" || piano.currentTime >= piano.duration) throw Error("Replay failed");
    await piano.dispose();
  });
  await page.reload();
  await testSynthOnly(page, file, moduleCode);
  await page.reload();
  await testKeyVelocity(page);
  assert.deepEqual(errors, []);
  console.log("Offline playback, local MIDI, audio output, live keys, controls and mobile layout passed.");
} finally {
  await browser.close();
}

async function testKeyVelocity(page) {
  await page.waitForFunction(() => window.decoded === 151);
  const expected = [];
  for (const pitch of [60, 66]) {
    const key = page.locator(`.key[data-pitch="${pitch}"]`);
    const { x, y, width, height } = await key.boundingBox();
    const move = depth => page.mouse.move(x + width / 2, y + height * depth);
    for (const [depth, layer] of [[0.06, 3], [0.94, 15]]) {
      await move(depth);
      await page.mouse.down();
      await page.waitForSelector(`.key.active[data-pitch="${pitch}"]`);
      await move(1 - depth); // Sliding within a held key keeps its initial velocity.
      expected.push(pitch + "-" + layer);
      assert.deepEqual(await page.evaluate(() => window.strikes.map(window.recordingId)), expected);
      await page.mouse.up();
      await page.waitForSelector(".key.active", { state: "detached" });
    }
  }
}
