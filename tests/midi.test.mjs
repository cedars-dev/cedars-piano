import test from "node:test";
import assert from "node:assert/strict";
import { writeMidi } from "midi-file";
import { parseMidi, Piano } from "../dist/index.js";

const note = (deltaTime, noteNumber, velocity, channel = 0) =>
  ({ deltaTime, noteNumber, channel, type: "noteOn", velocity });
const pedal = (deltaTime, value, channel = 0) =>
  ({ deltaTime, value, channel, type: "controller", controllerType: 64 });
const end = { deltaTime: 0, type: "endOfTrack" };
const midi = (...tracks) => Uint8Array.from(writeMidi({
  header: { format: tracks.length === 1 ? 0 : 1, ticksPerBeat: 480 },
  tracks: tracks.map(t => [...t, end]),
}, { running: true }));

test("tempo changes across tracks, dynamics and per-channel sustain", () => {
  const bytes = midi(
    [{ deltaTime: 480, type: "setTempo", microsecondsPerBeat: 1000000 }],
    [note(0, 60, 71), pedal(120, 127), note(120, 60, 0), pedal(720, 0)],
    [note(0, 60, 102, 1), note(480, 60, 0, 1)],
  );
  const { duration, notes, pedals } = parseMidi(bytes.buffer);
  assert.equal(duration, 1.5);
  assert.deepEqual(notes, [
    { pitch: 60, velocity: 71, start: 0, stop: 1.5, keyUp: 0.25, channel: 0, order: 0, releaseOrder: 3 },
    { pitch: 60, velocity: 102, start: 0, stop: 0.5, channel: 1, order: 1, releaseOrder: 5 },
  ]);
  assert.deepEqual(pedals, [
    { time: 0.125, pedal: "sustain", value: 127, channel: 0, order: 2 },
    { time: 1.5, pedal: "sustain", value: 0, channel: 0, order: 6 },
  ]);
});

test("running status, repeated pitches, velocity-zero release and a final held pedal", () => {
  const bytes = midi([note(0, 65, 94), note(120, 65, 74), note(120, 65, 0),
    pedal(0, 64), note(240, 65, 0), { deltaTime: 480, type: "text", text: "tail" }]);
  assert.deepEqual(parseMidi(bytes).notes.map(n => [n.start, n.stop]), [[0, 0.25], [0.125, 1]]);
});

test("real note-off, meta and SysEx events and a nonzero end-of-track delta", () => {
  const bytes = midi([{ type: "sysEx", data: [1, 2, 247], deltaTime: 0 },
    { type: "trackName", text: "Piano", deltaTime: 0 },
    note(480, 72, 55),
    { type: "noteOff", deltaTime: 240, channel: 0, noteNumber: 72, velocity: 45 }]);
  bytes[bytes.length - 4] = 120;
  const result = parseMidi(bytes);
  assert.equal(result.duration, 0.875);
  assert.deepEqual(result.notes, [{ pitch: 72, velocity: 55, start: 0.5, stop: 0.75, channel: 0, order: 0, releaseOrder: 1 }]);
});

test("bad files fail before playback", () => {
  assert.throws(() => parseMidi(midi([])), /No playable notes/);
  const valid = midi([note(0, 60, 70), note(480, 60, 0)]);
  for (let n = 0; n < valid.length; n++) assert.throws(() => parseMidi(valid.slice(0, n)));
  assert.throws(() => parseMidi(valid.with(9, 2)), /format/);
  assert.throws(() => parseMidi(valid.with(12, 255)), /SMPTE/);
  assert.throws(() => parseMidi(valid.with(22, 255).with(23, 255).with(24, 255).with(25, 255)), /length/);
  assert.throws(() => parseMidi(new Uint8Array(16 * 1024 * 1024 + 1)), /16 MB/);
});

test("load selects any playback source without audio and returns the score with pedal holds", async () => {
  const piano = new Piano();
  const bytes = midi([note(0, 60, 71), pedal(120, 127), note(120, 60, 0), pedal(720, 0)]);
  const file = new File([bytes], "test.mid");
  const url = URL.createObjectURL(file);
  const score = parseMidi(bytes);
  try {
    for (const source of [file, new Blob([bytes]), bytes.buffer, bytes, url, new URL(url), score]) {
      const pending = piano.load(source);
      assert.equal(piano.state, "loading");
      const piece = await pending;
      assert.deepEqual(piece, score);
      assert.equal(piano.duration, 1);
      assert.equal(piano.state, "stopped");
      assert.equal(piano.loop, null);
      assert.equal(piano.currentTime, 0);
      piano.loop = { start: 0.5 };
      assert.equal(piano.pedals.sustain, 127);
    }
  } finally {
    URL.revokeObjectURL(url);
    await piano.dispose();
  }
});

test("failed loads preserve the selection and reject oversized files before reading them", async () => {
  const piano = new Piano();
  await piano.load(midi([note(0, 60, 80), note(960, 60, 0)]));
  piano.loop = { start: 0.2, end: 0.9 };
  piano.currentTime = 0.5;
  await assert.rejects(piano.load(new Blob(["bad midi"])), /Invalid or truncated MIDI/);
  const oversized = new class extends Blob {
    get size() { return 16 * 1024 * 1024 + 1; }
    arrayBuffer() { assert.fail("Oversized file was read"); }
  }();
  await assert.rejects(piano.load(oversized), /16 MB/);
  assert.equal(piano.state, "paused");
  assert.equal(piano.duration, 1);
  assert.equal(piano.currentTime, 0.5);
  assert.deepEqual(piano.loop, { start: 0.2, end: 0.9 });
});

test("a slow file cannot replace a newer selection or survive stop or disposal", async () => {
  const piano = new Piano();
  const bytes = midi([note(0, 60, 80), note(480, 60, 0)]);
  const { promise, resolve } = Promise.withResolvers();
  const slow = new Blob([bytes]);
  slow.arrayBuffer = () => promise;
  const stale = piano.load(slow);
  await piano.load(midi([note(0, 64, 80), note(960, 64, 0)]));
  resolve(bytes.buffer);
  await assert.rejects(stale, { name: "AbortError" });
  assert.equal(piano.duration, 1);
  const stopped = piano.load(bytes);
  piano.stop();
  await assert.rejects(stopped, { name: "AbortError" });
  const disposed = piano.load(bytes);
  await piano.dispose();
  await assert.rejects(disposed, { name: "AbortError" });
  await assert.rejects(piano.load(bytes), /disposed/);
  assert.equal(piano.duration, 1);
});

test("piece, loop and transport operations need no browser until audio starts", () => {
  const piano = new Piano();
  const valid = { pitch: 60, velocity: 56, start: 0, stop: 1 };
  piano.setPiece({ duration: 10, notes: [valid] });
  assert.throws(() => piano.setPiece({ duration: 5, notes: [{ ...valid, pitch: -1 }] }));
  for (const gain of [-0.1, 1.1, NaN]) {
    assert.throws(() => piano.setPiece({ duration: 5, notes: [valid] }, { gain }), RangeError);
  }
  assert.equal(piano.duration, 10);
  assert.throws(() => { piano.loop = { start: 2, end: 2 }; }, RangeError);
  assert.throws(() => { piano.currentTime = Infinity; }, RangeError);
  assert.throws(() => { piano.playbackRate = 0; });
  assert.throws(() => { piano.volume = NaN; });
  piano.currentTime = 5;
  piano.loop = { start: 2, end: 8 };
  assert.equal(piano.currentTime, 5);
  piano.stop();
  assert.equal(piano.currentTime, 2);
  piano.loop = null;
  piano.stop();
  assert.equal(piano.currentTime, 0);
});

test("the loop is a snapshot and the playhead determines the resting state", () => {
  const piano = new Piano();
  const piece = { duration: 8, notes: [{ pitch: 60, velocity: 72, start: 0, stop: 1 }] };
  assert.equal(piano.state, "stopped");
  assert.equal(piano.playbackRate, 1);
  assert.equal(piano.loop, null);
  piano.setPiece(piece);
  const range = { start: 2 };
  piano.loop = range;
  range.start = 4;
  assert.deepEqual(piano.loop, { start: 2, end: 8 });
  assert.throws(() => { piano.loop.start = 1; }, TypeError);
  assert.equal(piano.currentTime, 2);
  piano.currentTime = 5;
  piano.playbackRate = 0.5;
  assert.equal(piano.state, "paused");
  assert.throws(() => { piano.loop = { start: 1, end: 9 }; }, RangeError);
  assert.equal(piano.currentTime, 5);
  piano.currentTime = 8;
  assert.equal(piano.currentTime, 2);
  assert.equal(piano.state, "stopped");
  piano.loop = null;
  piano.currentTime = 8;
  assert.equal(piano.state, "ended");
  piano.loop = { start: 1, end: 2 };
  piano.setPiece(piece);
  assert.equal(piano.loop, null);
  assert.equal(piano.state, "stopped");
});

const cc = (deltaTime, controllerType, value, channel = 0) =>
  ({ deltaTime, value, channel, type: "controller", controllerType });

test("sostenuto catches only keys already down, respecting same-tick order and channel", () => {
  const piece = parseMidi(midi([
    note(0, 60, 75), note(0, 62, 80, 1), cc(0, 66, 90), note(0, 64, 75),
    cc(120, 66, 127), note(120, 60, 0), note(0, 62, 0, 1), note(0, 64, 0),
    cc(720, 66, 0),
  ]));
  assert.deepEqual(piece.notes.map(n => [n.pitch, n.stop]), [[60, 1], [62, 0.25], [64, 0.25]]);
  assert.equal(piece.notes[0].keyUp, 0.25);
});

test("sustain and sostenuto can hand off a held note in either direction", () => {
  for (const [first, second] of [[64, 66], [66, 64]]) {
    const piece = parseMidi(midi([note(0, 40, 70), cc(120, first, 127), cc(120, second, 127),
      note(120, 40, 0), cc(120, first, 0), cc(480, second, 0)]));
    assert.equal(piece.notes[0].stop, 1);
    assert.equal(piece.notes[0].keyUp, 0.375);
  }
  const piece = parseMidi(midi([note(0, 44, 78), pedal(0, 127), note(120, 44, 0),
    cc(120, 66, 127), pedal(240, 0), cc(480, 66, 0)]));
  assert.equal(piece.notes[0].stop, 0.5, "a released key cannot be caught by sostenuto");
});

test("pedal positions survive tempo changes, seeking, loops and serialization", () => {
  const piece = parseMidi(midi([
    cc(0, 67, 127), note(0, 66, 70), pedal(120, 42), note(120, 66, 0),
    { deltaTime: 0, type: "setTempo", microsecondsPerBeat: 1000000 },
    pedal(120, 92), cc(120, 67, 0), pedal(120, 0), note(120, 70, 60), note(120, 70, 0),
  ]));
  assert.deepEqual(piece.pedals.map(e => e.time), [0, 0.125, 0.5, 0.75, 1]);
  assert.deepEqual(piece.notes.map(n => n.stop), [1, 1.5]);
  const piano = new Piano();
  piano.setPiece(JSON.parse(JSON.stringify(piece)));
  piano.currentTime = 0.6;
  assert.deepEqual(piano.pedals, { sustain: 92, sostenuto: 0, soft: 127 });
  piano.currentTime = 0.22;
  assert.equal(piano.pedals.sustain, 42);
  piano.loop = { start: 0.75, end: 1.25 };
  assert.deepEqual(piano.pedals, { sustain: 92, sostenuto: 0, soft: 0 });
  piano.currentTime = 1;
  assert.equal(piano.pedals.sustain, 0);
  piano.stop();
  assert.equal(piano.pedals.sustain, 92);
});

test("live pedals are isolated from playback and reset independently", () => {
  const piano = new Piano();
  piano.setPiece({ notes: [{ pitch: 60, velocity: 70, start: 0, stop: 0.2 }], duration: 1,
    pedals: [{ time: 0, pedal: "sustain", value: 32 }] });
  piano.setPedal("soft", 127);
  piano.setPedal("sustain", 90, 2);
  piano.setPedal("sustain", 50, 1);
  assert.equal(piano.livePedals.sustain, 90);
  piano.setPedal("sustain", 0, 2);
  assert.equal(piano.livePedals.sustain, 50);
  assert.throws(() => piano.setPedal("sustain", 128), RangeError);
  assert.throws(() => piano.setPedal("soft", 0, 16), RangeError);
  assert.throws(() => piano.setPedal("other", 1), TypeError);
  piano.resetLive();
  assert.deepEqual(piano.livePedals, { sustain: 0, soft: 0, sostenuto: 0 });
  assert.deepEqual(piano.pedals, { sustain: 32, soft: 0, sostenuto: 0 });
  piano.currentTime = 1;
  assert.equal(piano.pedals.sustain, 0);
});

test("Web MIDI follows the selected input, filters channels and cleans up on unplug", async () => {
  const piano = new Piano();
  const a = new EventTarget(), b = new EventTarget();
  const send = (input, ...data) => input.dispatchEvent(Object.assign(new Event("midimessage"), { data }));
  const detach = piano.attachMidiInput(a);
  send(a, 0xb2, 64, 51);
  assert.equal(piano.livePedals.sustain, 51);
  piano.attachMidiInput(b);
  send(a, 0xb0, 64, 100);
  assert.equal(piano.livePedals.sustain, 0);
  detach();
  send(b, 0xb1, 66, 127);
  send(b, 0xb0, 67, 127);
  send(b, 0xb0, 121, 0);
  assert.deepEqual(piano.livePedals, { sustain: 0, soft: 0, sostenuto: 127 });
  b.state = "disconnected";
  b.dispatchEvent(new Event("statechange"));
  send(b, 0xb0, 67, 127);
  assert.deepEqual(piano.livePedals, { sustain: 0, soft: 0, sostenuto: 0 });
  await piano.dispose();
  assert.throws(() => piano.attachMidiInput(b), /disposed/);
});

test("dense controller changes cannot expand into unbounded per-key automation", () => {
  const piano = new Piano();
  assert.throws(() => piano.setPiece({
    duration: 3,
    notes: Array.from({ length: 2001 }, () => ({ pitch: 60, velocity: 65, start: 0, stop: 2 })),
    pedals: Array.from({ length: 1000 }, (_, i) => ({ time: 1 + i / 1000, pedal: "sustain", value: 63 + i % 2 })),
  }), /overlapping pedal changes/);
});

test("a continuous pedal resting above zero does not keep silent notes alive", () => {
  const piece = parseMidi(midi([note(0, 60, 80), pedal(0, 1), note(96, 60, 0), pedal(4800, 127), pedal(4800, 0)]));
  assert.equal(piece.notes[0].keyUp, 0.1);
  assert.ok(piece.notes[0].stop > 3 && piece.notes[0].stop < 5);
  assert.equal(piece.pedals.length, 3);
  const held = parseMidi(midi([note(0, 60, 80), pedal(0, 1), note(96, 60, 0), pedal(96, 127), pedal(9600, 0)]));
  assert.equal(held.notes[0].stop, held.duration);
});
