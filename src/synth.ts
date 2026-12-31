import { balanceSample } from "./acoustics.js";

export type Mode = [hz: number, left: number, right: number, leftPhase: number, rightPhase: number];

// A short stereo room for the asset-free piano. Start after the direct
// strike and progressively damp high frequencies in the reflections.
export function synthRoom(ctx: AudioContext) {
  const rate = ctx.sampleRate;
  const room = ctx.createBuffer(2, Math.round(1.6 * rate), rate);
  let seed = 42;
  for (let channel = 0; channel < 2; channel++) {
    const data = room.getChannelData(channel);
    let previous = 0;
    for (let i = Math.round(0.014 * rate); i < data.length; i++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      const time = i / rate;
      previous += (seed / 2147483648 - 1 - previous) * (0.6 / (1 + 3 * time));
      data[i] = previous * 0.28 * Math.sqrt(rate / 48000) * Math.exp(-4.5 * time);
    }
  }
  return room;
}

// A remote bank may not even have delivered its tuning data yet.
function harmonics(hz: number, velocity: number) {
  const modes: Mode[] = [];
  for (let n = 1; n <= 8 && n * hz < 7500; n++) {
    const amplitude = 0.06 / n ** (1.65 - velocity / 155);
    modes.push([hz * n * Math.sqrt(1 + 0.00025 * n * n), amplitude, amplitude, n, n * 1.1]);
  }
  return modes;
}

// Render once per missing key/layer. The small bank index contains measured
// stereo partials, so even a cold strike can follow the tuning of the piano.
export function synthesize(ctx: AudioContext, pitch: number, velocity: number,
  model?: { modes: Mode[]; slope: number }) {
  const rate = 18000;
  const fundamental = 440 * 2 ** ((pitch - 69) / 12);
  const modes = model?.modes ?? harmonics(fundamental, velocity);
  const slope = model?.slope ?? Math.min(26, 6 * 2 ** ((pitch - 55) / 16));
  const strongest = modes[0][0];
  const tuning = strongest / Math.max(1, Math.round(strongest / fundamental));
  const attack = Math.round(rate * 0.4);
  const loop = Math.round(rate * Math.round(tuning * 0.4) / tuning);
  // balanceSample can shift one channel by a fraction of a millisecond.
  const audio = ctx.createBuffer(2, attack + loop + 18, rate);
  const left = audio.getChannelData(0), right = audio.getChannelData(1);
  const loss = Math.LN10 * slope / 20;

  function partial(angle: number, decay: number, lx: number, ly: number, rx: number, ry: number, frames: number) {
    const c = Math.cos(angle), s = Math.sin(angle);
    let x = 1, y = 0;
    for (let i = 0; i < frames; i++) {
      left[i] += x * lx - y * ly;
      right[i] += x * rx - y * ry;
      const d = i < attack ? decay : 1;
      const prev = x;
      x = (x * c - y * s) * d;
      y = (prev * s + y * c) * d;
    }
  }

  for (const [hz, l, r, pl, pr] of modes) {
    // Fit whole cycles in the loop. Higher partials die away faster during
    // the attack, then the shared piano envelope takes over the decay.
    const angle = 2 * Math.PI * Math.round(hz * loop / rate) / loop;
    const decay = Math.exp(-(loss + (hz / tuning - 1) * 0.55) / rate);
    partial(angle, decay, l * Math.cos(pl), l * Math.sin(pl), r * Math.cos(pr), r * Math.sin(pr), audio.length);
  }

  // A short, velocity-sensitive hammer strike excites the upper strings.
  const strength = Math.hypot(...modes.map(m => m[1])) * velocity / 127;
  for (let n = 2; n <= 16 && n * tuning < 8000; n++) {
    const step = 2 * Math.PI * tuning * n * Math.sqrt(1 + 0.0004 * n * n) / rate;
    const decay = Math.exp(-(35 + 4 * n) / rate);
    const level = strength / Math.sqrt(n);
    const x = level * Math.sin(n), y = -level * Math.cos(n);
    partial(step, decay, x, y, x, y, attack);
  }
  for (let i = 0; i < rate * 0.006; i++) {
    const ramp = i / (rate * 0.006);
    left[i] *= ramp;
    right[i] *= ramp;
  }
  balanceSample(audio);
  // Match Standard's attack level before the common dynamics and mixer.
  const count = Math.round(rate * 0.18);
  let power = 0;
  for (let i = 0; i < count; i++) power += left[i] ** 2 + right[i] ** 2;
  const target = -24.1 + (velocity - 68) * 0.21 - 0.025 * Math.max(0, 59 - pitch) - 0.24 * Math.max(0, pitch - 81);
  const norm = 10 ** (target / 20) / Math.sqrt(power / (2 * count));
  return { audio, modes, slope, norm, start: attack / rate, end: (attack + loop) / rate, gain: 0, tone: 0 };
}
