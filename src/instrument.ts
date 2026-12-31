import { balanceSample, hallGain } from "./acoustics.js";
import { dampingRate, type PlayedNote } from "./pedals.js";
import { sampleUrl } from "./sample-url.js";
import { synthesize, synthRoom, type Mode } from "./synth.js";

type Key = Pick<PlayedNote, "pitch" | "velocity" | "soft" | "sustain">;
type Model = {
  start: number; end: number; slope: number; norm: number;
  gain: number; tone: number; modes: Mode[];
  /** Gain offsets in dB for the three keys sharing this sample. */
  trim?: [number, number, number];
  dryTrim?: [number, number, number];
  /** dB per velocity step to offset the level change from the tone filter. */
  velocityTrim?: number;
};
type Manifest = Record<string, Model>;
export type EmbeddedBank = {
  bank: Manifest;
  files: Record<string, string>;
  /** Resolves when a streamed page has populated the index and hall. */
  ready?: Promise<void>;
  /** Resolve an inline MP3 still arriving in a streamed document. */
  waitForSample?: (id: string) => Promise<string | undefined>;
  /** Base64 of Standard’s st-pauls.flac. Required unless reverb is zero. */
  hall?: string;
};
export type Sample = Model & { root: number; velocity: number; audio: AudioBuffer; body?: AudioBuffer };
type Samples = Map<string, Sample>;
const openingRequests = 6;
type Voice = {
  pitch: number; start: number; end: number;
  resonances?: OscillatorNode[];
  partials: [hz: number, left: number, right: number][];
};

const db = (value: number) => 10 ** (value / 20);
const frequency = (pitch: number) => 440 * 2 ** ((pitch - 69) / 12);
const clamp = (x: number, min: number, max: number) => Math.min(max, Math.max(min, x));
const root = (pitch: number) => clamp(Math.round(pitch / 3) * 3, 21, 108);

function strikeVelocity(key: Key) {
  return key.soft ? Math.max(1, Math.round(key.velocity * 0.8)) : key.velocity;
}

// Keep the original strike numbers in the filenames. The middle three
// strikes are closer together for finer control at moderate velocities.
const layers = [3, 7, 9, 11, 15];
const layerVelocity = (layer: number) => layer * 8 - 4;
export const recordedVelocities = layers.map(layerVelocity);

// Resolve before the manifest arrives. At a midpoint keep the softer strike.
const layerForVelocity = Uint8Array.from({ length: 128 }, (_, v) =>
  layers.reduce((a, b) => Math.abs(v - layerVelocity(a)) <= Math.abs(v - layerVelocity(b)) ? a : b));

export function sampleId(key: Key) {
  return root(key.pitch) + "-" + layerForVelocity[strikeVelocity(key)];
}

function sampleKey(id: string) {
  const [root, layer] = id.split("-").map(Number);
  return { root, velocity: layerVelocity(layer) };
}

// Minimize transposition first, then match the hammer strike. Break ties
// consistently even when the same recordings finish in a different order.
function nearest(samples: Samples, pitch: number, velocity: number) {
  let best: Sample | undefined;
  for (const sample of samples.values()) {
    if (best) {
      const order = Math.abs(pitch - sample.root) - Math.abs(pitch - best.root)
        || Math.abs(velocity - sample.velocity) - Math.abs(velocity - best.velocity)
        || sample.velocity - best.velocity
        || sample.root - best.root;
      if (order >= 0) continue;
    }
    best = sample;
  }
  return best;
}

// Allow quiet strikes to recede. Ease off above forte to leave headroom
// for chords while keeping the differences between successive attacks.
export function dynamics(velocity: number) {
  return (velocity - 68) * 0.248
    - 0.00205 * Math.max(0, velocity - 74) ** 2
    - 0.014 * Math.max(0, 26 - velocity) ** 2;
}

// Estimate the power of overlapping attacks in units of a velocity-68 note.
// Reserve headroom for roughly three overlapping forte (+6 dB) strikes
// when the actual rendered peak isn't known.
const attackPower = Float64Array.from({ length: 128 }, (_, v) => db(dynamics(v)) ** 2);
const powerBudget = 12;

// Use one gain for the whole performance so accents keep their shape. The
// quiet-piece boost is optional, but even unboosted chords need headroom.
export function playbackGain(notes: readonly PlayedNote[], normalize = true) {
  const counts = new Uint32Array(128);
  let first = 0, power = 0, peak = 0;
  for (const note of notes) {
    const velocity = strikeVelocity(note);
    counts[velocity]++;
    while (note.start - notes[first].start > 0.1) {
      power -= attackPower[strikeVelocity(notes[first++])];
    }
    power += attackPower[velocity];
    peak = Math.max(peak, power);
  }
  const ceiling = Math.sqrt(powerBudget / peak);
  if (!normalize) return Math.min(1, ceiling);
  let loud = 0;
  for (let velocity = 127; velocity > 0; velocity--) {
    loud += counts[velocity];
    if (loud >= notes.length * 0.1) {
      const boost = db(clamp(dynamics(86) - dynamics(velocity), 0, 10));
      return Math.min(boost, ceiling);
    }
  }
  return 1;
}

function gain(context: AudioContext, to: AudioNode, value: number) {
  const node = context.createGain();
  node.gain.value = value;
  node.connect(to);
  return node;
}

// Model felt contact after a key is released. A shallower pedal increases
// damping, and raising the pedal again never restores energy already lost.
export function damperGate(ctx: AudioContext, out: GainNode, pitch: number) {
  const gate = gain(ctx, out, 1);
  let last = 0, level = 1, rate = 0;
  return {
    gate,
    set(depth: number, at: number, earliest = at) {
      level *= Math.exp(-rate * (at - last));
      rate = dampingRate(depth, pitch);
      last = at;
      if (at < earliest) return;
      gate.gain.setValueAtTime(level, at);
      if (rate > 0) gate.gain.setTargetAtTime(0, at, 1 / rate);
    },
  };
}

// Hybrid II Tuned. Synthesize a quieter pair of coupled strings per partial
// once per sample. The recorded attack stays on the direct signal path.
function stringBody(context: AudioContext, pitch: number, model: Model) {
  const rate = 18000;
  const frames = Math.round(rate * 2.65);
  const buffer = context.createBuffer(2, frames, rate);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  for (const [hz, ml, mr, pl, pr] of model.modes) {
    const n = Math.max(1, Math.round(hz / frequency(pitch)));
    const loss = 0.92 + model.slope * 0.073 + hz * 0.00042 + n * 0.046;
    const decay = Math.exp(-loss / rate);
    for (const side of [-1, 1]) {
      const spread = (0.36 + 0.0011 * hz + 0.12 * Math.cos(pitch * 1.49 + n)) * (side > 0 ? 1 : -0.72);
      const angle = 2 * Math.PI * (hz + clamp(spread * 0.55, -2.4, 2.4)) / rate;
      const cs = Math.cos(angle) * decay, sn = Math.sin(angle) * decay;
      const theta = side * 0.98 - 0.24 + 0.15 * Math.sin(n + pitch);
      const tilt = 0.65 * Math.min(1.6, n ** 0.26);
      const al = ml * tilt * (1 - 0.28 * side), ar = mr * tilt * (1 + 0.28 * side);
      const x = al * Math.cos(pl + theta), y = -al * Math.sin(pl + theta);
      const u = ar * Math.cos(pr + theta), v = -ar * Math.sin(pr + theta);
      let re = 1, im = 0;
      for (let i = 0; i < frames; i++) {
        left[i] += x * re + y * im;
        right[i] += u * re + v * im;
        const old = re;
        re = old * cs - im * sn;
        im = im * cs + old * sn;
      }
    }
  }
  for (let i = 0; i < frames; i++) {
    const fade = (1 - Math.exp(-i / (rate * 0.043))) ** 2 * Math.min(1, (frames - 1 - i) / (rate * 0.15));
    left[i] *= fade;
    right[i] *= fade;
  }
  return buffer;
}

// Only held keys can respond. Keep at most two matching partials per pair.
function resonate(context: AudioContext, out: AudioNode, other: Voice, key: Voice, lift: number) {
  const t = key.start;
  if (other.pitch === key.pitch || t >= other.end - 0.012) return;
  const matches = [];
  for (const [hz, ml, mr] of other.partials) {
    for (const [f, l, r] of key.partials) {
      const d = (f - hz) / (0.85 + 0.003 * hz);
      if (Math.abs(d) > 3) continue;
      const strength = Math.hypot(l, r) * Math.min(1, Math.hypot(ml, mr) * 24) * Math.exp(-0.5 * d * d);
      if (strength > 0.003) matches.push({ hz, strength });
    }
  }
  for (const { hz, strength } of matches.sort((a, b) => b.strength - a.strength).slice(0, 2)) {
    const osc = context.createOscillator();
    const gate = gain(context, out, 1);
    const envelope = gain(context, gate, 0);
    osc.frequency.value = hz;
    osc.connect(envelope);
    envelope.gain.setValueAtTime(0, t);
    envelope.gain.linearRampToValueAtTime(strength * 0.075 * 1.25 * (1 + 0.7 * lift), t + 0.043);
    envelope.gain.exponentialRampToValueAtTime(0.000001, t + 1.45);
    gate.gain.setTargetAtTime(0, other.end, 0.036);
    (key.resonances ??= []).push(osc);
    osc.start(t);
    osc.stop(t + 1.46);
  }
}

export class Instrument {
  private sampling = new AbortController();
  private manifest?: Promise<Manifest>;
  private models?: Manifest;
  private pending = new Map<string, Promise<Sample>>();
  readonly recordings: Samples = new Map();
  private synthetic: Samples = new Map();
  private hall?: Promise<void>;
  private impulse?: AudioBuffer;
  private generatedRoom?: AudioBuffer;
  private reverbUpdates = new Set<() => void>();
  private output?: GainNode;
  private voices: Voice[] = [];
  private bank?: EmbeddedBank | string;

  constructor(readonly context: AudioContext, bank: EmbeddedBank | string | URL | undefined, private volume: number,
    private reverbLevel = 1, readonly instant = true, private synthOnly = false,
    private readonly onFirstRecording?: () => void) {
    if (bank !== undefined) this.bank = typeof bank === "object" && "files" in bank ? bank : String(bank).replace(/\/+$/, "");
  }

  setSynthOnly(enabled: boolean) {
    this.synthOnly = enabled;
    if (enabled) this.sampling.abort();
    else this.sampling = new AbortController();
    for (const update of this.reverbUpdates) update();
  }

  setVolume(value: number) {
    this.volume = value;
    this.output?.gain.setTargetAtTime(value / 4, this.context.currentTime, 0.01);
  }

  setReverb(value: number, onError: (error: unknown) => void) {
    this.reverbLevel = value;
    if (!this.synthOnly && value && this.manifest && !this.hall) {
      const { signal } = this.sampling;
      this.loadHall().catch(error => { if (!signal.aborted) onError(error); });
    } else for (const update of this.reverbUpdates) update();
  }

  private async download(path: string, priority: RequestPriority) {
    const url = this.bank === undefined ? sampleUrl(path) : this.bank + "/" + path;
    const response = await fetch(url, { signal: this.sampling.signal, priority });
    if (!response.ok) throw new Error("Missing piano asset: " + path);
    return response;
  }

  private async decodeAudio(path: string, inline: (bank: EmbeddedBank) => string | undefined | Promise<string | undefined>,
    priority: RequestPriority = "auto") {
    if (typeof this.bank !== "object") {
      const response = await this.download(path, priority);
      return this.context.decodeAudioData(await response.arrayBuffer());
    }
    if (this.bank.ready) await this.bank.ready;
    const encoded = await inline(this.bank);
    this.sampling.signal.throwIfAborted();
    if (!encoded) throw new Error("Missing piano asset: " + path);
    if ("fromBase64" in Uint8Array && typeof Uint8Array.fromBase64 === "function") {
      return this.context.decodeAudioData(Uint8Array.fromBase64(encoded).buffer);
    }
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
    return this.context.decodeAudioData(bytes.buffer);
  }

  private loadHall() {
    return this.hall ??= this.decodeAudio("st-pauls.flac", bank => bank.hall).then(impulse => {
      if (impulse.numberOfChannels !== 2) throw new Error("Invalid stereo hall: st-pauls.flac");
      this.impulse = impulse;
      for (const update of this.reverbUpdates) update();
    }).catch(error => {
      this.hall = undefined;
      throw error;
    });
  }

  private async readManifest(): Promise<Manifest> {
    if (typeof this.bank !== "object") return (await this.download("bank.json", "high")).json();
    if (this.bank.ready) await this.bank.ready;
    return this.bank.bank;
  }

  private loadManifest() {
    return this.manifest ??= this.readManifest().then(bank => {
      // Future strikes can now use the piano's measured partials.
      this.synthetic.clear();
      this.models = bank;
      return bank;
    }).catch(error => {
      this.manifest = undefined;
      throw error;
    });
  }

  async load() {
    await Promise.all([this.loadManifest(), this.reverbLevel && this.loadHall()]);
  }

  private async decode(id: string) {
    // A key's filename is known before its loop and voicing data arrive.
    const opening = this.pending.size + this.recordings.size < openingRequests;
    const [bank, audio] = await Promise.all([
      this.loadManifest(),
      this.decodeAudio(id + ".mp3", bank => bank.files[id] ?? bank.waitForSample?.(id), opening ? "high" : "auto"),
    ]);
    this.sampling.signal.throwIfAborted();
    const model = bank[id];
    if (!model) throw new Error("Unknown piano sample: " + id);
    if (audio.numberOfChannels !== 2 || audio.duration < model.end) throw new Error("Invalid piano sample: " + id);
    balanceSample(audio);
    const key = sampleKey(id);
    return { ...model, ...key, audio, body: stringBody(this.context, key.root, model) };
  }

  private request(id: string) {
    let loading = this.pending.get(id);
    if (!loading) {
      loading = this.decode(id).then(sample => {
        this.recordings.set(id, sample);
        this.synthetic.delete(id);
        // Don't leave a queue of synthesized notes playing until the next
        // timer tick in a throttled tab.
        if (this.instant && !this.synthOnly && this.recordings.size === 1) this.onFirstRecording?.();
        return sample;
      }).finally(() => this.pending.delete(id));
      this.pending.set(id, loading);
    }
    return loading;
  }

  // Each recording becomes usable independently. One stalled download must
  // never hold up a later key or the dry signal while the hall is loading.
  warm(notes: readonly Key[]) {
    if (this.synthOnly) return;
    if (!this.manifest) this.loadManifest().catch(() => {});
    if (this.reverbLevel && !this.hall) this.loadHall().catch(() => {});
    for (const note of notes) {
      const id = sampleId(note);
      if (!this.recordings.has(id) && !this.pending.has(id)) this.request(id).catch(() => {});
    }
  }

  async start(notes: readonly Key[], signal?: AbortSignal) {
    if (this.synthOnly) return;
    if (!this.instant) return this.prepare(notes, signal);
    this.warm(notes);
    // Give an MP3 already in memory a short chance to decode on a cold
    // attack. Never wait for the network or the rest of the passage.
    if (notes.length && typeof this.bank === "object") {
      const id = sampleId(notes[0]);
      const first = this.pending.get(id);
      if (first && this.bank.files[id]) {
        await Promise.race([first.catch(() => {}), new Promise(done => setTimeout(done, 12))]);
      }
    }
  }

  async prepare(notes: readonly Key[], signal?: AbortSignal) {
    if (this.synthOnly) return;
    const sampling = this.sampling.signal;
    const stop = signal ? AbortSignal.any([signal, sampling]) : sampling;
    stop.throwIfAborted();
    // Switching to synthesis can unblock a key or a piece even if an
    // embedded bank has stalled before delivering its index.
    let cancel: () => void;
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(stop.reason);
      stop.addEventListener("abort", cancel, { once: true });
    });
    try {
      await Promise.race([this.prepareRecordings(notes, stop), aborted]);
    } catch (error) {
      if (!sampling.aborted) throw error;
    } finally {
      stop.removeEventListener("abort", cancel!);
    }
    signal?.throwIfAborted();
  }

  private async prepareRecordings(notes: readonly Key[], signal: AbortSignal) {
    const ids = [...new Set(notes.map(sampleId))].filter(id => !this.recordings.has(id));
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        signal.throwIfAborted();
        const id = ids[next++];
        if (!this.recordings.has(id)) await this.request(id);
      }
    };
    await Promise.all([this.load(), ...Array.from({ length: Math.min(openingRequests, ids.length) }, worker)]);
  }

  connect(level = 1) {
    const ctx = this.context;
    // Keep measured peaks linear. Only soften excursions near full scale,
    // e.g. when live keys are played over an already loud chord.
    if (!this.output) {
      const shape = ctx.createWaveShaper();
      const knee = 0.95, margin = 0.99 - knee;
      const curve = new Float32Array(4097);
      for (let i = 0; i < curve.length; i++) {
        const x = 4 * (i / 2048 - 1);
        curve[i] = Math.abs(x) <= knee ? x : Math.sign(x) * (knee + margin * Math.tanh((Math.abs(x) - knee) / margin));
      }
      shape.curve = curve;
      shape.connect(ctx.destination);
      this.output = gain(ctx, shape, this.volume / 4);
    }
    const master = gain(ctx, this.output, 0.76 * level);
    const bass = ctx.createBiquadFilter();
    bass.type = "lowshelf";
    bass.frequency.value = 185;
    bass.gain.value = -2;
    bass.connect(master);
    const dry = gain(ctx, bass, 1);
    // Each passage has its own tail. Adjust the return without interrupting
    // held keys or carrying echoes across seeks.
    let effect: { reverb: ConvolverNode; wet: GainNode } | undefined;
    const updateReverb = () => {
      const amount = this.reverbLevel * hallGain(ctx.sampleRate);
      if (this.synthOnly && amount) this.generatedRoom ??= synthRoom(ctx);
      const impulse = this.synthOnly ? this.generatedRoom : this.impulse;
      if (effect && effect.reverb.buffer !== impulse) {
        const previous = effect;
        previous.wet.gain.setTargetAtTime(0, ctx.currentTime, 0.01);
        setTimeout(() => dry.disconnect(previous.reverb), 80);
        effect = undefined;
      }
      if (effect) {
        effect.wet.gain.setTargetAtTime(amount, ctx.currentTime, 0.01);
      } else if (amount && impulse) {
        const reverb = ctx.createConvolver();
        reverb.normalize = false;
        reverb.buffer = impulse;
        dry.connect(reverb);
        const wet = gain(ctx, bass, amount);
        reverb.connect(wet);
        effect = { reverb, wet };
      }
    };
    updateReverb();
    this.reverbUpdates.add(updateReverb);
    const disconnect = () => {
      this.reverbUpdates.delete(updateReverb);
      master.disconnect();
    };
    const cut = () => {
      master.gain.setTargetAtTime(0, ctx.currentTime, 0.005);
      setTimeout(disconnect, 45);
    };
    return {
      out: dry,
      silence: () => {
        this.voices = [];
        cut();
      },
      ringOut: (onDecay: () => void) => {
        this.voices = [];
        // Fade the input shared by the direct path and the convolver.
        // The hall can then play out only the reflections already in flight.
        dry.gain.setTargetAtTime(0, ctx.currentTime, 0.005);
        const timer = setTimeout(() => {
          disconnect();
          onDecay();
        }, 45 + (effect?.reverb.buffer?.duration ?? 0) * 1000);
        return () => {
          clearTimeout(timer);
          cut();
        };
      },
      finish: () => setTimeout(disconnect, 4000),
    };
  }

  sampleFor(note: Key) {
    const id = sampleId(note);
    if (!this.synthOnly) {
      const recording = this.recordings.get(id) ?? nearest(this.recordings, note.pitch, strikeVelocity(note));
      // Leave the requested ID free for the real recording, even after a failed load.
      if (recording) return recording;
    }
    let model = this.synthetic.get(id);
    if (!model) {
      const key = sampleKey(id);
      model = { ...key, ...synthesize(this.context, key.root, key.velocity, this.models?.[id]) };
      this.synthetic.set(id, model);
    }
    return model;
  }

  sound(model: Sample, out: GainNode, note: Key | PlayedNote, when: number, length: number,
    { elapsed = 0, speed = 1, onend }: { elapsed?: number; speed?: number; onend?: () => void } = {}) {
    const ctx = this.context;
    const { pitch } = note;
    const velocity = strikeVelocity(note);
    const lift = (note.sustain ?? 0) / 127;
    if ("damping" in note && note.damping) {
      const damper = damperGate(ctx, out, pitch);
      out = damper.gate;
      let previous: number | undefined;
      for (const point of note.damping) {
        const t = when + (point.time - note.start) / speed - elapsed;
        if (t >= when + length) break;
        if (t < when) previous = point.depth;
        else if (previous !== undefined) {
          damper.set(previous, when);
          previous = undefined;
        }
        damper.set(point.depth, t, when);
      }
      if (previous !== undefined) damper.set(previous, when);
    }
    const rate = 2 ** ((pitch - model.root) / 12);
    // A distant velocity layer still gets the requested dynamics, but
    // keep the brightness correction within the range of normal strikes.
    const delta = clamp(velocity - model.velocity, -19, 19);
    // Reflections reinforce some pitches and soften others. Match each
    // key at both ends of the reverb control, then interpolate in dB.
    const slot = pitch - model.root + 1;
    const wet = model.trim?.[slot] ?? 0;
    const dry = model.dryTrim?.[slot] ?? wet;
    const trim = dry + this.reverbLevel * (wet - dry) + delta * (model.velocityTrim ?? 0);
    const level = db(trim + dynamics(velocity) - (model.velocity - 68) * 0.21 - (note.soft ? 2 : 0));
    const end = when + length;
    const key: Voice = {
      pitch, start: when, end,
      partials: model.modes.map(([hz, l, r]) => [hz * rate, l * level, r * level]),
    };
    this.voices = this.voices.filter(v => v.end > when || v.start > when - 0.44);
    // Bound the cost of matching partials in dense, heavily pedaled passages.
    if (this.voices.length >= 32) this.voices.shift();
    let repeat = 0;
    for (const voice of this.voices) {
      if (voice.start > when) continue;
      if (!elapsed) resonate(ctx, out, voice, key, lift);
      if (voice.pitch === pitch && when - voice.start < 0.44) repeat = Math.exp(-(when - voice.start) * 3);
    }
    this.voices.push(key);

    // Standard's hammer attack arrives within about 4 ms. When borrowing
    // from more than two octaves above, cap that lead-in at 16 ms and
    // fade in as for a seek so a short bass note is audible on time.
    elapsed += Math.max(0, 0.004 / rate - 0.016);
    const offset = elapsed * rate;
    const peak = level * db(model.gain);
    let body: AudioBufferSourceNode | undefined;
    if (model.body && offset < model.body.duration) {
      body = ctx.createBufferSource();
      // With dampers lifted the coupled strings contribute more to the ring.
      const ring = peak * (0.17 + 0.16 * lift);
      const envelope = gain(ctx, out, elapsed ? 0 : ring);
      body.buffer = model.body;
      body.playbackRate.value = rate;
      body.connect(envelope);
      if (elapsed) envelope.gain.linearRampToValueAtTime(ring, when + Math.min(length, 0.006));
      envelope.gain.setTargetAtTime(0, end, 0.11);
      body.start(when, offset);
      body.stop(end + 0.72);
    }

    const filter = ctx.createBiquadFilter();
    filter.type = "highshelf";
    filter.frequency.value = clamp(frequency(pitch) * 2.3, 1050, 3400);
    // Keep the detail of soft attacks without making the upper register
    // brittle. Interpolate more gently where a note has few overtones.
    const presence = clamp(3.35 - (velocity - 65) * 0.032 - Math.max(0, pitch - 62) * 0.08, 0, 4.8);
    // The gentlest strikes change color fastest, especially in the bass.
    const sensitivity = clamp(0.15 - (pitch - 33) * 0.002, 0.035, 0.15) * (velocity < 52 ? 1.6 : 1);
    const tone = model.tone + presence + delta * sensitivity - (note.soft ? 3 : 0);
    const edge = 2.25 - repeat * 1.65;
    filter.gain.value = tone + edge * Math.exp(-elapsed / 0.036);
    filter.gain.setTargetAtTime(tone - 0.9, when + 0.010, 0.036);
    filter.connect(out);

    const source = ctx.createBufferSource();
    if (onend) source.onended = onend;
    source.buffer = model.audio;
    source.playbackRate.value = rate;
    source.loop = true;
    source.loopStart = model.start;
    source.loopEnd = model.end;
    const amp = gain(ctx, filter, 0);
    source.connect(amp);
    const envelope = amp.gain;
    const tail = model.start / rate - elapsed;
    const volume = (t: number) => Math.max(1e-8, model.norm * peak * db(-model.slope * Math.max(0, (elapsed + t) * rate - model.start)));
    envelope.setValueAtTime(elapsed ? 0 : volume(0), when);
    if (elapsed) envelope.linearRampToValueAtTime(volume(0), when + Math.min(0.006, length * 0.4));
    if (tail > 0 && tail < length) envelope.setValueAtTime(volume(tail), when + tail);
    if (length > tail) envelope.exponentialRampToValueAtTime(volume(length), end);
    const final = volume(length);
    envelope.setValueAtTime(final, end);

    // A quick damper knee followed by a softer, register-dependent release.
    const basic = pitch <= 48 ? 0.54 - (pitch - 36) * 0.11 / 12 :
      pitch <= 60 ? 0.43 - (pitch - 48) * 0.1 / 12 :
      pitch <= 72 ? 0.33 - (pitch - 60) * 0.02 / 12 : 0.31 + (pitch - 72) * 0.09 / 12;
    const reach = clamp(0.83 + (elapsed + length) * 0.36, 0.85, 1.16);
    const release = basic * 1.8 * reach;
    envelope.exponentialRampToValueAtTime(Math.max(1e-8, final * db(-11)), end + basic * 0.26);
    envelope.exponentialRampToValueAtTime(Math.max(1e-8, final * db(-36)), end + release * 0.53);
    envelope.exponentialRampToValueAtTime(Math.max(1e-8, final * 0.00027), end + release);
    source.start(when, offset < model.end ? offset : model.start + (offset - model.start) % (model.end - model.start));
    source.stop(end + release + 0.01);
    return () => {
      const now = ctx.currentTime;
      if (key.end <= now) return;
      key.end = now;
      // Cancel queued attacks before they can enter the fading hall.
      const stop = when >= now ? now : now + 0.04;
      source.stop(stop);
      body?.stop(stop);
      if (when >= now) {
        key.resonances?.forEach(osc => osc.stop(now));
        this.voices = this.voices.filter(voice => voice !== key);
      }
    };
  }
}
