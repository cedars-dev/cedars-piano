import type { Note, Piece } from "./midi.js";

export type Pedal = "sustain" | "sostenuto" | "soft";
export type PedalState = Record<Pedal, number>;
export interface PedalEvent {
  time: number;
  pedal: Pedal;
  /** MIDI controller value, 0–127. */
  value: number;
  channel?: number;
  /** Break ties with key events at the same time. */
  order?: number;
}

export function pedalFor(controller: number): Pedal | undefined {
  if (controller === 64) return "sustain";
  if (controller === 66) return "sostenuto";
  if (controller === 67) return "soft";
}

export function emptyPedals(): PedalState {
  return { sustain: 0, sostenuto: 0, soft: 0 };
}

export function checkChannel(channel: number) {
  if (!Number.isInteger(channel) || channel < 0 || channel > 15) throw new RangeError("Expected MIDI channel 0–15.");
}

function checkValue(pedal: Pedal, value: number) {
  if (!Object.hasOwn(emptyPedals(), pedal)) throw new TypeError("Unknown piano pedal.");
  if (!Number.isInteger(value) || value < 0 || value > 127) throw new RangeError("Expected a MIDI value from 0 to 127.");
}

interface Key {
  down: boolean;
  captured: boolean;
  depth: number;
  damp: (value: number) => void;
}

/** A separate keyboard and pedal mechanism for each MIDI channel. */
export class PedalBoard {
  readonly state = emptyPedals();
  private keys = new Set<Key>();

  get keyCount() { return this.keys.size; }

  press(damp: Key["damp"]) {
    const key = { down: true, captured: false, depth: 127, damp };
    this.keys.add(key);
    return {
      release: () => {
        if (!key.down) return;
        key.down = false;
        this.update(key);
      },
      forget: () => this.keys.delete(key),
    };
  }

  private update(key: Key) {
    const depth = key.down || key.captured ? 127 : this.state.sustain;
    if (depth !== key.depth) {
      key.depth = depth;
      key.damp(depth);
    }
    if (!depth) this.keys.delete(key);
  }

  set(pedal: Pedal, value: number) {
    checkValue(pedal, value);
    const before = this.state[pedal];
    if (before === value) return;
    this.state[pedal] = value;
    if (pedal === "soft") return;
    if (pedal === "sostenuto" && (before >= 64) === (value >= 64)) return;
    for (const key of this.keys) {
      if (pedal === "sostenuto") key.captured = value >= 64 && key.down;
      this.update(key);
    }
  }

  reset() {
    Object.assign(this.state, emptyPedals());
    for (const key of this.keys) key.damp(0);
    this.keys.clear();
  }
}

export function combined(states: Iterable<PedalState>): PedalState {
  const result = emptyPedals();
  for (const s of states) {
    result.soft = Math.max(result.soft, s.soft);
    result.sostenuto = Math.max(result.sostenuto, s.sostenuto);
    result.sustain = Math.max(result.sustain, s.sustain);
  }
  return result;
}

export function dampingRate(depth: number, pitch: number) {
  return (1 - depth / 127) ** 2 * Math.min(19, Math.max(8, 14 + (pitch - 60) * 0.12));
}

export type DamperPoint = { time: number; depth: number };
export type PlayedNote = Note & {
  soft?: boolean;
  sustain?: number;
  damping?: DamperPoint[];
};
export type Performance = {
  notes: PlayedNote[];
  duration: number;
  states: { time: number; state: PedalState }[];
};

export function stateAt(states: Performance["states"], time: number) {
  let low = 0, high = states.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (states[mid].time <= time) low = mid + 1;
    else high = mid;
  }
  return low ? states[low - 1].state : emptyPedals();
}

// Compile once so a loop or seek can begin inside a pedal-held chord.
// On an unordered tie, apply the pedal before the key. MIDI preserves wire order.
export function perform(piece: Piece): Performance {
  const { duration } = piece;
  const states: Performance["states"] = [];
  const notes: PlayedNote[] = piece.notes.map(n => ({ ...n, stop: n.keyUp ?? n.stop }));
  if (!piece.pedals?.length) return { notes, duration, states };

  const boards = Array.from({ length: 16 }, () => new PedalBoard());
  const positions = boards.map(board => board.state);
  // One pedal change can add an automation point to every ringing note.
  // Bound this expansion independently of the input file's event count.
  let remainingUpdates = 2_000_000;
  const events: { time: number; order: number; run: () => void }[] = [];
  let now = 0;
  for (const { time, pedal, value, channel = 0, order = 0 } of piece.pedals) {
    checkChannel(channel);
    if (!Number.isFinite(time) || time < 0 || time > duration) throw new RangeError("Pedal outside piece.");
    events.push({ time, order, run() {
      const board = boards[channel];
      if (pedal !== "soft" && board.state[pedal] !== value) {
        remainingUpdates -= board.keyCount;
        if (remainingUpdates < 0) throw new RangeError("Too many overlapping pedal changes to play in the browser.");
      }
      board.set(pedal, value);
      states.push({ time, state: combined(positions) });
    } });
  }
  for (const n of notes) {
    const board = boards[n.channel ?? 0];
    const release = n.stop;
    let key: ReturnType<PedalBoard["press"]>;
    events.push({ time: n.start, order: n.order ?? 1, run() {
      n.soft = board.state.soft >= 64;
      n.sustain = board.state.sustain;
      // Real pedals often hover just above zero. Stop scheduling changes
      // after 12 time constants (>100 dB lost) even at 4× playback.
      let remaining = 12 * 4;
      key = board.press(depth => {
        const last = n.damping?.at(-1);
        if (last) remaining -= (now - last.time) * dampingRate(last.depth, n.pitch);
        if (remaining <= 0) {
          key.forget();
          return;
        }
        if (!depth) n.stop = now;
        else {
          (n.damping ??= []).push({ time: now, depth });
          const rate = dampingRate(depth, n.pitch);
          n.stop = rate ? Math.min(duration, now + remaining / rate) : duration;
        }
      });
    } });
    events.push({ time: release, order: n.releaseOrder ?? 1, run() {
      n.stop = duration;
      key.release();
    } });
  }
  events.sort((a, b) => a.time - b.time || a.order - b.order);
  for (const e of events) {
    now = e.time;
    e.run();
  }
  return { notes, duration, states };
}
