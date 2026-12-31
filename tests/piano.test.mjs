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

function mockAudio(t) {
  const context = {
    resume: async () => {},
    close: async () => {},
    decodeAudioData: async () => ({ numberOfChannels: 2, duration: 6, sampleRate: 48000, getChannelData: () => new Float32Array(8) }),
    createBuffer: (_, frames) => ({ getChannelData: () => new Float32Array(frames) }),
  };
  globalThis.AudioContext = class { constructor() { return context; } };
  t.after(() => { delete globalThis.AudioContext; });
  return context;
}

const smallBank = { "63-9": bank["63-9"], "60-9": bank["60-9"], "72-7": bank["72-7"] };

test("opening the player decodes middle C first, then every recording without user input", async t => {
  const context = mockAudio(t);
  const { promise, resolve } = Promise.withResolvers();
  const decoded = [];
  const decode = context.decodeAudioData;
  context.decodeAudioData = async bytes => {
    decoded.push(new Uint8Array(bytes)[0]);
    if (decoded.length === 1) await promise;
    return decode(bytes);
  };
  const resume = t.mock.method(context, "resume");
  const samples = { bank: smallBank, files: { "60-9": "AQ==", "63-9": "Ag==", "72-7": "Aw==" }, hall: "BA==" };
  const piano = new Piano({ samples });
  await new Promise(done => setImmediate(done));
  assert.deepEqual(decoded, [1]);
  resolve();
  await new Promise(done => setImmediate(done));
  assert.deepEqual(decoded.sort(), [1, 2, 3, 4]);
  piano.setPiece({ duration: 1, notes: [{ pitch: 72, velocity: 55, start: 0, stop: 1 }] });
  await Promise.all([piano.preload(), piano.preload()]);
  assert.equal(decoded.length, 4);
  assert.equal(resume.mock.callCount(), 0);
  assert.equal(piano.state, "stopped");
  assert.equal(piano.currentTime, 0);
  await piano.dispose();
});

test("the package fetches middle C alongside the index and shares one background load", async t => {
  mockAudio(t);
  const { promise, resolve } = Promise.withResolvers();
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, { priority }) => {
    const file = new URL(url).pathname.split("/").at(-1);
    assert.equal(url, new URL("../samples/" + file, import.meta.url).href);
    requests.push([file, priority]);
    if (file === "bank.json") {
      await promise;
      return Response.json(smallBank);
    }
    return new Response(read(file));
  });
  const piano = new Piano({ reverb: 0 });
  await piano.unlockAudio();
  assert.deepEqual(requests, [["bank.json", "high"], ["60-9.mp3", "high"]]);
  resolve();
  await Promise.all([piano.preload(), piano.preload()]);
  assert.deepEqual(requests.map(([file]) => file), ["bank.json", "60-9.mp3", "63-9.mp3", "72-7.mp3"]);
  await piano.dispose();
});

test("a missing middle C does not stop the bank, and retry only loads the missing file", async t => {
  mockAudio(t);
  const urls = [], errors = [];
  t.mock.method(globalThis, "fetch", async url => {
    urls.push(url);
    if (url.endsWith("bank.json")) return Response.json(smallBank);
    if (url.endsWith("60-9.mp3") && urls.filter(u => u === url).length === 1) return new Response("", { status: 404 });
    return new Response(read(url.split("/").at(-1)));
  });
  const piano = new Piano({ samples: "/sound/", onError: error => errors.push(error) });
  await assert.rejects(piano.preload(), /Missing piano asset: 60-9.mp3/);
  assert.equal(errors.length, 1);
  assert.deepEqual(urls, ["/sound/bank.json", "/sound/60-9.mp3", "/sound/st-pauls.flac", "/sound/63-9.mp3", "/sound/72-7.mp3"]);
  await piano.preload();
  assert.equal(urls.length, 6);
  assert.equal(urls.at(-1), "/sound/60-9.mp3");
  await piano.dispose();
  await assert.rejects(piano.unlockAudio(), /disposed/);
});

test("a dry piano skips the hall, loads it once when enabled and can recover from failure", async t => {
  mockAudio(t);
  const urls = [], errors = [];
  t.mock.method(globalThis, "fetch", async url => {
    urls.push(url);
    if (url.endsWith("bank.json")) return Response.json(smallBank);
    if (url === "/standard/st-pauls.flac" && !errors.length) return new Response("", { status: 404 });
    return new Response(read(url.split("/").at(-1)));
  });
  const dry = new Piano({ samples: "/dry", reverb: 0 });
  await dry.preload();
  assert.ok(!urls.includes("/dry/st-pauls.flac"));
  dry.reverb = 0.4;
  dry.reverb = 0.7;
  await dry.preload();
  dry.reverb = 0;
  dry.reverb = 1;
  await dry.preload();
  assert.equal(urls.filter(u => u === "/dry/st-pauls.flac").length, 1);
  await dry.dispose();

  const piano = new Piano({ samples: "/standard", onError: error => errors.push(error) });
  await assert.rejects(piano.preload(), /Missing piano asset: st-pauls.flac/);
  assert.equal(errors.length, 1);
  await piano.preload();
  await piano.dispose();
  assert.equal(urls.filter(u => u === "/standard/st-pauls.flac").length, 2);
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
  const piano = new Piano({ synthOnly: true });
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
  const context = mockAudio(t);
  context.resume = async () => { throw new Error("Audio unavailable"); };
  const errors = [];
  const piano = new Piano({ synthOnly: true, onError: error => errors.push(error) });
  const input = new EventTarget();
  piano.attachMidiInput(input);
  input.dispatchEvent(Object.assign(new Event("midimessage"), { data: [0x90, 60, 68] }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Audio unavailable/);
  assert.deepEqual(piano.liveKeys, []);
  assert.equal(piano.state, "stopped");
  await piano.dispose();
});

test("synth-only skips assets and can interrupt a pending sample load", async t => {
  globalThis.AudioContext = class { resume() {} close() {} };
  t.after(() => { delete globalThis.AudioContext; });
  const urls = [], signals = [];
  t.mock.method(globalThis, "fetch", (url, { signal }) => {
    urls.push(url);
    signals.push(signal);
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
  assert.deepEqual(urls, ["/bank/bank.json", "/bank/60-9.mp3"]);
  piano.synthOnly = true;
  await loading;
  await piano.unlockAudio();
  assert.equal(urls.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
  piano.synthOnly = false;
  assert.equal(urls.length, 4);
  assert.ok(!signals.at(-1).aborted);
  await piano.dispose();
  assert.ok(signals.every(signal => signal.aborted));
});

test("switching to synth releases a wait on an incomplete HTML stream", async t => {
  const context = mockAudio(t);
  const decode = t.mock.method(context, "decodeAudioData");
  const { promise, resolve } = Promise.withResolvers();
  const samples = { bank: smallBank, files: {}, ready: promise };
  const piano = new Piano({ samples, reverb: 0 });
  const waiting = piano.preload();
  piano.synthOnly = true;
  await waiting;
  samples.files = { "60-9": "AQ==", "63-9": "Ag==", "72-7": "Aw==" };
  resolve();
  piano.synthOnly = false;
  await piano.preload();
  assert.equal(decode.mock.callCount(), 3);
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
