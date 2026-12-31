import { Instrument, playbackGain, sampleId, type EmbeddedBank, type Sample } from "./instrument.js";
import { checkMidiSize, includePedalHolds, parseMidi, readMidi, type Piece, type Note } from "./midi.js";
import { LiveKeyboard } from "./live.js";
import { checkChannel, emptyPedals, perform, stateAt, type Pedal, type Performance } from "./pedals.js";

export type { Pedal, PedalEvent, PedalState } from "./pedals.js";
export { parseMidi, type Piece, type Note, type EmbeddedBank };

export type PlaybackSource = string | URL | Blob | ArrayBuffer | Uint8Array | Piece;
export type PlaybackState = "stopped" | "loading" | "playing" | "paused" | "ended";

export interface PianoOptions {
  /** Standard samples directory or an inline bank for offline use. */
  samples?: string | URL | EmbeddedBank;
  /** Use synthesized piano and reverb without loading any audio assets. */
  synthOnly?: boolean;
  /** Linear volume from 0 to 1. Defaults to 1. */
  volume?: number;
  /** Boost quiet pieces by up to 10 dB, without affecting live keys. Defaults to false. */
  normalize?: boolean;
  /** Reverb level from 0 (dry, skips the hall download) to 1 (default). */
  reverb?: number;
  /** Start immediately (default), or wait for recordings for the opening or the whole piece. */
  preload?: "instant" | "opening" | "piece";
  /** Report asynchronous playback, reverb and MIDI input errors. */
  onError?: (error: unknown) => void;
}

type Loop = Readonly<{ start: number; end: number }>;
// Keep a full window of playable audio in reserve while the next one loads.
const bufferSeconds = 4;

// Include notes already ringing at a seek and the next loop entrance.
// A short loop only needs to be prepared once, even at high speed.
function passage(piece: Performance, start: number, length: number, loop: Loop | null) {
  const notes: Performance["notes"] = [];
  const right = loop?.end ?? piece.duration;
  const collect = (from: number, to: number) => {
    for (const note of piece.notes) {
      if (note.start >= right || note.start > to) break;
      if (note.stop > from) notes.push(note);
    }
  };
  collect(start, start + length);
  if (loop && start + length >= right && start > loop.start) {
    collect(loop.start, Math.min(start, loop.start + (start + length - right)));
  }
  return notes;
}

function range(value: number, low: number, high: number) {
  if (!Number.isFinite(value) || value < low || value > high) {
    throw new RangeError(`Expected a value between ${low} and ${high}.`);
  }
  return value;
}

function validateKey(pitch: number, velocity: number) {
  if (!Number.isInteger(pitch) || !Number.isInteger(velocity)) throw new TypeError("Expected MIDI integers.");
  range(pitch, 0, 127);
  range(velocity, 1, 127);
}

function validate(piece: Piece): Piece {
  range(piece.duration, Number.EPSILON, Number.MAX_SAFE_INTEGER / 1e6);
  if (!piece.notes.length) throw new Error("Empty piece.");
  const notes = piece.notes.map(({ pitch, velocity, start, stop, keyUp, channel = 0, order, releaseOrder }) => {
    checkChannel(channel);
    if (keyUp !== undefined) range(keyUp, start, stop);
    validateKey(pitch, velocity);
    range(start, 0, piece.duration);
    range(stop, 0, piece.duration);
    if ((keyUp ?? stop) <= start) throw new RangeError("A note must end after it starts.");
    return { pitch, velocity, start, stop, keyUp, channel, order, releaseOrder };
  });
  return { ...piece, notes: notes.sort((a, b) => a.start - b.start) };
}

async function readSource(source: PlaybackSource, signal: AbortSignal) {
  if (typeof source === "string" || source instanceof URL) {
    const response = await fetch(source, { signal });
    if (!response.ok) throw new Error(`Could not load MIDI (HTTP ${response.status}).`);
    source = await response.arrayBuffer();
  } else if (source instanceof Blob) {
    checkMidiSize(source.size);
    source = await source.arrayBuffer();
  } else if ("notes" in source) {
    return validate(source);
  }
  signal.throwIfAborted();
  return readMidi(source);
}

export class Piano {
  private instrument?: Instrument;
  private bank?: string | URL | EmbeddedBank;
  private synth: boolean;
  private warming = new AbortController();
  private readonly mode: NonNullable<PianoOptions["preload"]>;
  private readonly onError: (error: unknown) => void;
  private piece?: Performance;
  private readonly normalize: boolean;
  private pieceGain = 1;
  private region: Loop | null = null;
  private position = 0;
  private rate = 1;
  private level: number;
  private reverbLevel: number;
  private request?: { controller: AbortController; resume: boolean };
  private transport?: {
    start: number; at: number; timer: number;
    cancel: (letRing: boolean) => void;
    refresh: (modeChanged?: boolean) => void;
    finish: () => void;
  };
  private cutTail?: () => void;
  private keyboard = new LiveKeyboard(() => this.audio);
  private closed = false;

  constructor(options: PianoOptions = {}) {
    this.bank = options.samples;
    this.synth = options.synthOnly ?? false;
    this.normalize = options.normalize ?? false;
    this.mode = options.preload ?? "instant";
    this.onError = options.onError ?? console.error;
    this.reverbLevel = range(options.reverb ?? 1, 0, 1);
    this.level = range(options.volume ?? 1, 0, 1);
  }

  private get audio() {
    if (this.closed) throw new Error("Piano has been disposed.");
    return this.instrument ??= new Instrument(new AudioContext({ latencyHint: "interactive" }),
      this.bank, this.level, this.reverb, this.mode === "instant", this.synth,
      () => this.transport?.refresh());
  }

  /** Track playback only. Live keys and background sample requests don't change the state. */
  get state(): PlaybackState {
    if (this.transport) return "playing";
    if (this.request) return "loading";
    if (this.piece && this.position >= this.duration) return "ended";
    return this.position === (this.loop?.start ?? 0) ? "stopped" : "paused";
  }
  get duration() { return this.piece?.duration ?? 0; }
  /** Change the sound of upcoming strikes without interrupting held keys. */
  get synthOnly() { return this.synth; }
  set synthOnly(value: boolean) {
    if (this.synth === value) return;
    this.synth = value;
    this.instrument?.setSynthOnly(value);
    this.transport?.refresh(true);
  }

  get volume() { return this.level; }
  set volume(value: number) {
    this.level = range(value, 0, 1);
    this.instrument?.setVolume(value);
  }

  /** Reverb level for playback and live keys, from 0 (dry) to 1. */
  get reverb() { return this.reverbLevel; }
  set reverb(value: number) {
    this.reverbLevel = range(value, 0, 1);
    this.instrument?.setReverb(value, this.onError);
  }

  /** Playback multiplier from 0.25 to 4. The default is 1. */
  get playbackRate() { return this.rate; }
  set playbackRate(value: number) {
    range(value, 0.25, 4);
    const t = this.currentTime;
    this.rate = value;
    this.jump(t);
  }

  /** Position in seconds at the original tempo, including when playing slowly. */
  get currentTime() {
    if (!this.transport) return this.position;
    const { start, at } = this.transport;
    const elapsed = Math.max(0, this.audio.context.currentTime - at) * this.rate;
    if (!this.loop) return Math.min(this.duration, start + elapsed);
    const { start: a, end: b } = this.loop;
    return a + (start - a + elapsed) % (b - a);
  }
  set currentTime(seconds: number) {
    this.jump(range(seconds, 0, this.duration));
  }

  /** Repeat [start, end) in score seconds. Assign null to clear the loop. */
  get loop(): Loop | null { return this.region; }
  set loop(value: { start: number; end?: number } | null) {
    const time = this.currentTime;
    if (value === null) this.region = null;
    else {
      const { start, end = this.duration } = value;
      range(start, 0, this.duration);
      range(end, start + 0.1, this.duration);
      this.region = Object.freeze({ start, end });
    }
    this.jump(time);
  }

  /** Call on a user gesture to unlock audio. Samples are decoded on demand. */
  async unlockAudio() {
    const audio = this.audio;
    await Promise.all([audio.context.resume(), audio.start([])]);
  }

  /** Select a file or piece without starting audio. Returns the score for inspection. */
  async load(source: PlaybackSource): Promise<Piece> {
    if (this.closed) throw new Error("Piano has been disposed.");
    this.request?.controller.abort();
    const request = { controller: new AbortController(), resume: false };
    this.request = request;
    const { signal } = request.controller;
    try {
      const piece = await readSource(source, signal);
      signal.throwIfAborted();
      const played = perform(piece);
      // Keep the current track playing until the replacement is valid.
      this.halt("cut");
      this.select(played);
      return includePedalHolds(piece, played);
    } finally {
      if (this.request === request) this.request = undefined;
    }
  }

  /** A measured linear gain (0–1) can replace the automatic level for this piece. */
  setPiece(piece: Piece, { gain }: { gain?: number } = {}) {
    const next = perform(validate(piece));
    if (gain !== undefined) range(gain, 0, 1);
    this.interrupt("cut");
    this.select(next, gain);
  }

  private select(piece: Performance, gain = playbackGain(piece.notes, this.normalize)) {
    this.warming.abort();
    this.warming = new AbortController();
    this.piece = piece;
    this.pieceGain = gain;
    this.region = null;
    this.position = 0;
  }

  /** Decode the whole piece, or just the next few seconds at playback speed. */
  async preload(seconds?: number) {
    if (!this.piece) throw new Error("Select a piece before preloading.");
    if (this.synth) return;
    const { signal } = this.warming;
    const at = this.currentTime;
    const start = at >= this.duration ? 0 : at;
    const notes = seconds === undefined ? this.piece.notes
      : passage(this.piece, start, range(seconds, 0, Number.MAX_VALUE) * this.rate, this.loop);
    try {
      await this.audio.prepare(notes, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }

  /** Start a MIDI file or piece, or resume the selected piece. Resolves when playback starts. */
  async play(source?: PlaybackSource) {
    if (source === undefined) {
      if (!this.piece) throw new Error("Select a piece before playing.");
      if (this.transport) return;
    }
    await this.begin(source);
  }

  private async begin(source?: PlaybackSource) {
    this.interrupt("cut");
    const request = { controller: new AbortController(), resume: source === undefined };
    this.request = request;
    const { signal } = request.controller;
    try {
      // Resume synchronously from the initiating gesture, before fetching MIDI.
      const audio = this.audio;
      const [, piece] = await Promise.all([
        audio.context.resume(),
        source === undefined ? this.piece! : readSource(source, signal).then(perform),
      ]);
      signal.throwIfAborted();
      const { resume } = request;
      const start = resume && this.position < piece.duration ? this.position : 0;
      const required = this.mode === "piece" ? piece.notes
        : passage(piece, start, bufferSeconds * this.rate, resume ? this.loop : null);
      await audio.start(required, signal);
      signal.throwIfAborted();
      if (!resume) this.select(piece);
      this.schedule(start);
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (this.request === request) this.request = undefined;
    }
  }

  private jump(seconds: number) {
    const loop = this.loop;
    if (loop && (seconds < loop.start || seconds >= loop.end)) seconds = loop.start;
    this.position = seconds;
    // A seek can supersede a stalled sample. Leave a pending MIDI import alone.
    if (this.request?.resume) {
      if (seconds < this.duration) void this.begin().catch(this.onError);
      else this.interrupt("cut");
      return;
    }
    const playing = !!this.transport;
    this.halt("cut");
    if (playing && seconds < this.duration) this.schedule(seconds);
  }

  private schedule(start: number) {
    const piece = this.piece!;
    const { notes, duration } = piece;
    const audio = this.audio, samples = audio.recordings;
    const bus = audio.connect(this.pieceGain);
    const { start: left, end: right } = this.loop ?? { start: 0, end: duration };
    const span = right - left;
    const looping = !!this.loop;
    const speed = this.rate;
    const at = audio.context.currentTime + 0.035;
    const origin = at - start / speed;
    const active = new Map<() => void, { when: number; cycle: number; index: number; sample: Sample }>();
    const ahead = new AbortController();
    const reserve = bufferSeconds * speed;
    // Schedule through throttled timers when every attack has a playable voice.
    const lookahead = (this.mode === "opening" ? 0.45 : 1.5) * speed;
    let buffered = start;
    const cancel = (letRing: boolean) => {
      ahead.abort();
      if (letRing && this.reverb) {
        this.cutTail = bus.ringOut(() => { this.cutTail = undefined; });
      } else bus.silence();
      for (const end of active.keys()) end();
      active.clear();
    };
    let cycle = 0, next = 0;
    let loaded = samples.size;
    // Rebuild the queue from the first changed attack, keeping the same
    // audio clock. Never restart a ringing note or a pedal tail.
    const rewind = (force: boolean) => {
      const cutoff = audio.context.currentTime + 0.006;
      let rewound = false;
      for (const [end, queued] of active) {
        if (queued.when <= cutoff) continue;
        if (!rewound) {
          if (!force && queued.sample === audio.sampleFor(notes[queued.index])) continue;
          cycle = queued.cycle;
          next = queued.index;
          rewound = true;
        }
        end();
        active.delete(end);
      }
    };
    // Schedule on the audio clock. A dropped animation frame cannot delay a note.
    const tick = (modeChanged = false) => {
      if (modeChanged) buffered = 0;
      if (modeChanged || (audio.instant && !this.synth && samples.size !== loaded)) {
        loaded = samples.size;
        rewind(modeChanged);
      }
      const now = Math.max(start, (audio.context.currentTime - origin) * speed);
      const until = now + lookahead;
      if (!this.synth && this.mode !== "piece" && now + reserve >= buffered && (looping || buffered < right)) {
        // Decode in score order several seconds ahead of the audio scheduler.
        const from = looping ? left + (now - left) % span : now;
        const upcoming = passage(piece, from, 2 * reserve, this.loop);
        buffered = now + 2 * reserve;
        if (audio.instant) audio.warm(upcoming);
        else audio.prepare(upcoming, ahead.signal).catch(() => {
          // A failed speculative fetch is retried at the playhead below.
        });
      }
      if (looping && cycle + right <= now) {
        cycle = Math.floor((now - left) / span) * span;
        next = 0;
      }
      while (cycle + left < until) {
        while (next < notes.length) {
          const note = notes[next];
          if (note.start >= right || cycle + note.start > until) break;
          const hit = Math.max(now, cycle + left, cycle + note.start);
          const remaining = cycle + Math.min(note.stop, right) - hit;
          if (remaining > 0.003) {
            if (!this.synth && !audio.instant && !samples.has(sampleId(note))) {
              // Leave the cursor on this attack. If its deadline approaches,
              // freeze the clock and resume from the same position once ready.
              if (hit <= now + 0.08 * speed) void this.begin().catch(this.onError);
              return;
            }
            const elapsed = (hit - (cycle + note.start)) / speed;
            const when = origin + hit / speed;
            const sample = audio.sampleFor(note);
            const end = audio.sound(sample, bus.out, note, when, remaining / speed, {
              elapsed, speed, onend: () => active.delete(end),
            });
            active.set(end, { when, cycle, index: next, sample });
          }
          next++;
        }
        if (!looping || cycle + right > until) break;
        cycle += span;
        next = 0;
      }
      if (!looping && now >= duration) {
        this.position = duration;
        this.halt("finish");
      }
    };
    const finish = () => { ahead.abort(); bus.finish(); };
    this.transport = { start, at, cancel, refresh: tick, finish, timer: window.setInterval(tick, 32) };
    tick();
  }

  private halt(mode: "finish" | "pause" | "cut") {
    // A fresh passage should not inherit reflections from the last pause.
    if (mode === "cut") {
      this.cutTail?.();
      this.cutTail = undefined;
    }
    if (!this.transport) return;
    const { timer, cancel, finish } = this.transport;
    window.clearInterval(timer);
    if (mode === "finish") finish();
    else cancel(mode === "pause");
    this.transport = undefined;
  }

  private interrupt(mode: "pause" | "cut") {
    this.request?.controller.abort();
    this.request = undefined;
    this.position = this.currentTime;
    this.halt(mode);
  }

  /** Freeze the playhead and let the hall decay. */
  pause() {
    this.interrupt("pause");
  }

  /** Rewind to the piece or loop start and let the hall decay. */
  stop() {
    this.pause();
    this.position = this.loop?.start ?? 0;
  }

  /** Recorded controller values at the playhead. Independent of live playing. */
  get pedals() {
    const time = this.currentTime;
    if (!this.piece || time >= this.duration) return emptyPedals();
    return { ...stateAt(this.piece.states, time) };
  }

  get livePedals() { return this.keyboard.pedals; }
  get liveKeys() { return this.keyboard.pitches; }

  /** Set a live pedal to a MIDI controller value (0–127). */
  setPedal(pedal: Pedal, value: number, channel = 0) {
    if (this.closed) throw new Error("Piano has been disposed.");
    this.keyboard.setPedal(pedal, value, channel);
  }

  /** Listen to a Web MIDI input chosen by the host. Returns a disconnect function. */
  attachMidiInput(input: MIDIInput) {
    if (this.closed) throw new Error("Piano has been disposed.");
    return this.keyboard.attach(input, this.onError);
  }

  /** Release all live keys and pedals, without stopping the track. */
  resetLive() { this.keyboard.reset(); }

  /** Play a live note and release it after duration seconds (default 0.5). Resolves on attack. */
  async playNote(pitch: number, { duration = 0.5, velocity = 72, channel = 0 } = {}) {
    validateKey(pitch, velocity);
    range(duration, Number.EPSILON, 30);
    await this.keyboard.press(pitch, velocity, channel, duration).ready;
  }

  /** Play a live key independently of the transport. Call the returned function to release. */
  async noteOn(pitch: number, velocity = 72, channel = 0): Promise<() => void> {
    validateKey(pitch, velocity);
    const { ready, release } = this.keyboard.press(pitch, velocity, channel);
    await ready;
    return release;
  }

  async dispose() {
    if (this.closed) return;
    this.interrupt("cut");
    this.closed = true;
    this.warming.abort();
    this.keyboard.dispose();
    const instrument = this.instrument;
    this.instrument = undefined;
    await instrument?.context.close();
  }
}
