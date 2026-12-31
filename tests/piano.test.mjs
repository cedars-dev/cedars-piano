import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { build } from "esbuild";
import { Piano } from "tiny-grand";
import { Piano as Engine } from "tiny-grand/engine";

const read = path => readFileSync(new URL("../samples/" + path, import.meta.url));
const bank = JSON.parse(read("bank.json"));

test("the distributed engine and sample bank carry their notices", () => {
  const text = path => readFileSync(new URL("../" + path, import.meta.url), "utf8").trim();
  assert.ok(text("dist/index.js").includes(text("LICENSE")));
  assert.ok(text("dist/bundled.js").includes(text("LICENSE")));
  const credits = text("samples/credits.txt");
  assert.ok(text("NOTICE").includes(credits));
  assert.match(credits, /https:\/\/creativecommons\.org\/licenses\/by\/4\.0\//);
});

test("only the default entry exposes the complete bank as static URLs to bundlers", () => {
  const assets = entry => {
    const code = readFileSync(new URL(import.meta.resolve(entry)), "utf8");
    return [...code.matchAll(/new URL\(["']\.\.\/samples\/([^"']+)["'],\s*import\.meta\.url\)/g)]
      .map(match => match[1]).sort();
  };
  assert.deepEqual(assets("tiny-grand"),
    ["bank.json", "st-pauls.flac", ...Object.keys(bank).map(id => id + ".mp3")].sort());
  assert.deepEqual(assets("tiny-grand/engine"), []);
});

test("each piano pitch uses the nearest root and dynamics, preferring softer ties", async () => {
  // Sample selection is internal to the bank, independent of the public player API.
  const { outputFiles } = await build({
    entryPoints: ["src/instrument.ts"], format: "esm", bundle: true, write: false,
  });
  const { sampleId } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  const used = new Set();
  for (let pitch = 21; pitch <= 108; pitch++) {
    for (let velocity = 1; velocity <= 127; velocity++) {
      const id = sampleId({ pitch, velocity });
      const [root, layer] = id.split("-").map(Number);
      assert.ok(Math.abs(root - pitch) <= 1);
      const closest = [20, 52, 68, 84, 116].reduce((a, b) =>
        Math.abs(velocity - a) <= Math.abs(velocity - b) ? a : b);
      assert.equal(layer * 8 - 4, closest);
      assert.equal(sampleId({ pitch, velocity, soft: true }),
        sampleId({ pitch, velocity: Math.round(velocity * 0.8) }));
      used.add(id);
    }
  }
  assert.equal(used.size, 150);
  assert.deepEqual(used, new Set(Object.keys(bank)));
  for (const id of used) {
    const sample = bank[id];
    assert.ok(sample.start > 0 && sample.end > sample.start && sample.slope > 0);
    assert.ok(sample.modes.length && sample.modes.every(m => m.length === 5 && m.every(Number.isFinite)));
    assert.ok(read(id + ".mp3").length > 10000);
  }
});

test("Standard ships only the indexed recordings and stays below 6 MB", () => {
  const dir = new URL("../samples/", import.meta.url);
  const files = readdirSync(dir).filter(name => !name.startsWith("."));
  const mp3s = files.filter(name => name.endsWith(".mp3"));
  assert.deepEqual(mp3s.sort(), Object.keys(bank).map(id => id + ".mp3").sort());
  const bytes = files.reduce((n, file) => n + statSync(new URL(file, dir)).size, 0);
  assert.ok(bytes < 6_000_000, `Standard is ${bytes} bytes`);
});

test("preloading shares work, never starts playback and discards a replaced piece", async t => {
  let decodes = 0;
  globalThis.AudioContext = class {
    async decodeAudioData() {
      decodes++;
      return { numberOfChannels: 2, duration: 6, sampleRate: 48000, getChannelData: () => new Float32Array(8) };
    }
    createBuffer(_, frames) { return { getChannelData: () => new Float32Array(frames) }; }
    close() {}
  };
  t.after(() => { delete globalThis.AudioContext; });
  const piano = new Piano({ samples: { bank, files: { "60-9": "AA==" } }, reverb: 0 });
  const piece = pitch => ({ duration: 1, notes: [{ pitch, velocity: 70, start: 0, stop: 1 }] });
  await assert.rejects(piano.preload(), /Select a piece/);
  piano.setPiece(piece(72));
  const stale = piano.preload();
  piano.setPiece(piece(60));
  await Promise.all([stale, piano.preload(), piano.preload()]);
  await piano.preload();
  assert.equal(decodes, 1);
  assert.equal(piano.state, "stopped");
  assert.equal(piano.currentTime, 0);
  await piano.dispose();
});

test("new Piano() unlocks audio without waiting for the bank or hall", async t => {
  let resumed = false;
  globalThis.AudioContext = class {
    resume() { resumed = true; }
    close() {}
  };
  t.after(() => { delete globalThis.AudioContext; });
  const requests = [];
  t.mock.method(globalThis, "fetch", (url, { signal }) => {
    requests.push(new URL(url).pathname.split("/").at(-1));
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  const piano = new Piano();
  let ready = false;
  const loading = piano.unlockAudio().then(() => { ready = true; });
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.ok(resumed && ready);
    assert.deepEqual(requests, ["bank.json", "st-pauls.flac"]);
  } finally {
    piano.synthOnly = true;
    await loading;
    await piano.dispose();
  }
});

test("the package fetches opening notes alongside the index, once per recording", async t => {
  mockAudio(t);
  const { promise, resolve } = Promise.withResolvers();
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, { priority }) => {
    const file = new URL(url).pathname.split("/").at(-1);
    assert.equal(url, new URL("../samples/" + file, import.meta.url).href);
    requests.push([file, priority]);
    if (file === "bank.json") await promise;
    return new Response(read(file));
  });
  const piano = new Piano({ reverb: 0 });
  const note = (pitch, start) => ({ pitch, start, stop: start + 0.2, velocity: 68 });
  piano.setPiece({ notes: [note(60, 0), note(61, 0.1), note(63, 0.4), note(72, 5)], duration: 6 });
  const opening = piano.preload(1);
  assert.deepEqual(requests, [["bank.json", "high"], ["60-9.mp3", "high"], ["63-9.mp3", "high"]]);
  resolve();
  await opening;
  await piano.preload(1);
  assert.equal(requests.length, 3);
  await piano.preload();
  assert.equal(requests.length, 4);
  assert.equal(requests[3][0], "72-9.mp3");
  await piano.dispose();
});

function mockAudio(t) {
  const context = {
    resume: async () => {},
    close: async () => {},
    decodeAudioData: async () => ({ numberOfChannels: 2, duration: 6, sampleRate: 48000, getChannelData: () => new Float32Array(8) }),
    createBuffer: (_, frames) => ({ getChannelData: () => new Float32Array(frames) }),
  };
  globalThis.AudioContext = class { constructor() { return context; } };
  t.after(() => { delete globalThis.AudioContext; });
}

test("external samples use the selected directory, retry failed loads and share the cache", async t => {
  mockAudio(t);
  const urls = [];
  t.mock.method(globalThis, "fetch", async url => {
    urls.push(url);
    if (url.endsWith(".mp3") && urls.filter(u => u.endsWith(".mp3")).length === 1) return new Response("", { status: 404 });
    return new Response(read(url.split("/").at(-1)));
  });
  const piano = new Piano({ samples: "/sound/", preload: "opening" });
  await Promise.all([piano.unlockAudio(), piano.unlockAudio()]);
  assert.deepEqual(urls, ["/sound/bank.json", "/sound/st-pauls.flac"]);
  await assert.rejects(piano.noteOn(60, 70), /Missing piano asset/);
  // A new load and a simultaneous request for the same key share one response.
  const first = piano.noteOn(60, 70);
  const second = piano.noteOn(60, 70);
  await piano.dispose();
  await Promise.all([first, second]);
  assert.deepEqual(urls, ["/sound/bank.json", "/sound/st-pauls.flac", "/sound/60-9.mp3", "/sound/60-9.mp3"]);
  await assert.rejects(piano.unlockAudio(), /disposed/);
});

test("waiting for recordings requires the hall unless dry and retries after failure", async t => {
  const urls = [];
  globalThis.AudioContext = class {
    resume() {}
    close() {}
    async decodeAudioData(bytes) {
      assert.deepEqual(Buffer.from(bytes), read("st-pauls.flac"));
      return { numberOfChannels: 2 };
    }
  };
  t.after(() => { delete globalThis.AudioContext; });
  let available = false;
  t.mock.method(globalThis, "fetch", async url => {
    urls.push(url);
    if (!available && url.endsWith(".flac")) return new Response("", { status: 404 });
    return new Response(read(url.split("/").at(-1)));
  });
  const dry = new Piano({ samples: "/dry", reverb: 0, preload: "opening" });
  await dry.unlockAudio();
  assert.deepEqual(urls, ["/dry/bank.json"]);
  const piano = new Piano({ samples: "/standard", preload: "opening" });
  await assert.rejects(piano.unlockAudio(), /Missing piano asset: st-pauls.flac/);
  available = true;
  dry.reverb = 0.4;
  dry.reverb = 0.7;
  await dry.unlockAudio();
  dry.reverb = 0;
  dry.reverb = 1;
  await dry.unlockAudio();
  assert.equal(urls.filter(u => u === "/dry/st-pauls.flac").length, 1);
  await dry.dispose();
  await piano.unlockAudio();
  await piano.dispose();
  assert.equal(urls.filter(u => u === "/standard/st-pauls.flac").length, 2);

  const samples = { bank, files: {} };
  const embedded = new Piano({ samples, preload: "piece" });
  await assert.rejects(embedded.unlockAudio(), /Missing piano asset: st-pauls.flac/);
  await embedded.dispose();
  const inlineDry = new Piano({ samples, reverb: 0, preload: "piece" });
  await inlineDry.unlockAudio();
  await inlineDry.dispose();
});

test("stop cancels pending MIDI without starting a stale performance", async t => {
  globalThis.AudioContext = class { resume() {} close() {} };
  t.after(() => { delete globalThis.AudioContext; });
  t.mock.method(globalThis, "fetch", (_, {signal}) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  const piano = new Piano();
  const pending = piano.play("piece.mid");
  assert.equal(piano.state, "loading");
  piano.stop();
  await pending;
  assert.equal(piano.state, "stopped");
  await piano.dispose();
});

test("playNote validates duration and MIDI values before opening audio", async () => {
  const piano = new Piano();
  for (const duration of [0, -1, NaN, Infinity, 31]) {
    await assert.rejects(piano.playNote(60, { duration }), RangeError);
  }
  await assert.rejects(piano.playNote(128), RangeError);
  await assert.rejects(piano.playNote(60, { velocity: 0 }), RangeError);
  await assert.rejects(piano.playNote(60, { channel: 16 }), RangeError);
  assert.deepEqual(piano.liveKeys, []);
});

test("invalid playback sources reject without replacing the selected piece or loop", async t => {
  mockAudio(t);
  const piano = new Piano();
  await assert.rejects(piano.play(), /Select a piece/);
  piano.setPiece({ duration: 3, notes: [{ pitch: 60, velocity: 72, start: 0, stop: 1 }] });
  piano.loop = { start: 1, end: 2 };
  await assert.rejects(piano.play({ duration: 1, notes: [] }), /Empty piece/);
  await assert.rejects(piano.play(new Blob(["bad MIDI"])), /Invalid or truncated MIDI/);
  assert.equal(piano.state, "stopped");
  assert.equal(piano.duration, 3);
  assert.deepEqual(piano.loop, { start: 1, end: 2 });
  assert.equal(piano.currentTime, 1);
  await piano.dispose();
});

test("Web MIDI reports note failures through the piano's error handler", async t => {
  mockAudio(t);
  const errors = [];
  const piano = new Piano({
    samples: { bank, files: {} }, reverb: 0, preload: "opening", onError: error => errors.push(error),
  });
  const input = new EventTarget();
  piano.attachMidiInput(input);
  input.dispatchEvent(Object.assign(new Event("midimessage"), { data: [0x90, 60, 68] }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Missing piano asset: 60-9.mp3/);
  assert.deepEqual(piano.liveKeys, []);
  assert.equal(piano.state, "stopped");
  await piano.dispose();
});

test("synth-only skips assets and can interrupt a pending sample load", async t => {
  globalThis.AudioContext = class { resume() {} close() {} };
  t.after(() => { delete globalThis.AudioContext; });
  const urls = [];
  t.mock.method(globalThis, "fetch", (url, { signal }) => {
    urls.push(url);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  const piano = new Engine({ synthOnly: true, samples: "/bank" });
  assert.equal(piano.synthOnly, true);
  piano.setPiece({ duration: 1, notes: [{ pitch: 60, velocity: 60, start: 0, stop: 1 }] });
  await piano.unlockAudio();
  await piano.preload();
  piano.reverb = 0.4;
  assert.deepEqual(urls, []);
  piano.synthOnly = false;
  const loading = piano.preload();
  assert.deepEqual(urls, ["/bank/bank.json", "/bank/st-pauls.flac", "/bank/60-7.mp3"]);
  piano.synthOnly = true;
  await loading;
  await piano.unlockAudio();
  assert.equal(urls.length, 3);
  await piano.dispose();
});

test("every key has a bounded gain adjustment", () => {
  for (const model of Object.values(bank)) {
    if (model.velocityTrim !== undefined) {
      // Even at the maximum filter offset, compensation stays below 1 dB.
      assert.ok(Number.isFinite(model.velocityTrim) && Math.abs(model.velocityTrim) * 19 < 1);
    }
    for (const trim of [model.trim, model.dryTrim]) {
      assert.equal(trim.length, 3);
      assert.ok(trim.every(v => Number.isFinite(v) && Math.abs(v) <= 3));
    }
  }
});

test("reverb defaults to 1 and accepts levels from 0 to 1 at startup and during use", () => {
  assert.equal(new Piano().reverb, 1);
  assert.throws(() => new Piano({ reverb: NaN }), RangeError);
  assert.throws(() => new Piano({ reverb: 1.5 }), RangeError);
  const piano = new Piano({ reverb: 0 });
  assert.equal(piano.reverb, 0);
  piano.reverb = 0.5;
  assert.throws(() => { piano.reverb = -1; }, RangeError);
  assert.throws(() => { piano.reverb = NaN; }, RangeError);
  assert.equal(piano.reverb, 0.5);
});
