import { pedalFor, perform, type Pedal, type PedalEvent, type Performance } from "./pedals.js";

/** MIDI pitch and note-on velocity. All times are seconds on the original timeline. */
export interface Note {
  pitch: number;
  velocity: number;
  start: number;
  stop: number;
  channel?: number;
  /** Physical release when the pedal extends stop. */
  keyUp?: number;
  /** Within-tick MIDI order for simultaneous controller and key changes. */
  order?: number;
  releaseOrder?: number;
}

export interface Piece {
  notes: readonly Note[];
  pedals?: readonly PedalEvent[];
  duration: number;
}

type Event =
  | { tick: number; type: "tempo"; micros: number }
  | { tick: number; type: "pedal"; channel: number; pedal: Pedal; value: number }
  | { tick: number; type: "on" | "off"; channel: number; pitch: number; velocity: number };

function check(valid: boolean, message = "Invalid or truncated MIDI file."): asserts valid {
  if (!valid) throw new Error(message);
}

// Each track has a hard boundary. A length or running status in one track
// must never cause bytes to be read from the next track.
class Reader {
  private pos = 0;
  constructor(private bytes: Uint8Array) {}
  get remaining() { return this.bytes.length - this.pos; }

  byte() {
    check(this.remaining > 0);
    return this.bytes[this.pos++];
  }

  uint(n: number) {
    let value = 0;
    while (n--) value = value * 256 + this.byte();
    return value;
  }

  variable() {
    let value = 0;
    for (let i = 0; i < 4; i++) {
      const b = this.byte();
      value = value * 128 + (b & 127);
      if (b < 128) return value;
    }
    throw new Error("Invalid MIDI variable-length number.");
  }

  take(n: number) {
    check(n <= this.remaining);
    this.pos += n;
    return this.bytes.subarray(this.pos - n, this.pos);
  }

  chunk(tag: string) {
    check(String.fromCharCode(...this.take(4)) === tag);
    return new Reader(this.take(this.uint(4)));
  }
}

function readTrack(track: Reader, events: Event[]) {
  let tick = 0;
  let running = 0;
  while (track.remaining) {
    tick += track.variable();
    const byte = track.byte();
    if (byte === 0xff) {
      running = 0;
      const kind = track.byte();
      const size = track.variable();
      if (kind === 0x2f) {
        check(size === 0);
        return tick;
      }
      if (kind === 0x51) {
        check(size === 3);
        const micros = track.uint(3);
        check(micros > 0, "Invalid MIDI tempo.");
        events.push({ tick, type: "tempo", micros });
      } else track.take(size);
    } else if (byte === 0xf0 || byte === 0xf7) {
      running = 0;
      track.take(track.variable());
    } else {
      if (byte >= 128) running = byte;
      check(running >= 128 && running < 240);
      const channel = running & 15;
      const kind = running >> 4;
      const first = byte < 128 ? byte : track.byte();
      const second = kind === 12 || kind === 13 ? 0 : track.byte();
      check(first < 128 && second < 128);
      if (kind === 8 || kind === 9) {
        const type = kind === 9 && second > 0 ? "on" : "off";
        events.push({ tick, type, channel, pitch: first, velocity: second });
      } else if (kind === 11) {
        const pedal = pedalFor(first);
        if (pedal) events.push({ tick, type: "pedal", channel, pedal, value: second });
      }
    }
    check(events.length <= 500_000, "Too many events to play in the browser.");
  }
  return tick;
}

export function checkMidiSize(bytes: number) {
  check(bytes <= 16 * 1024 * 1024, "Choose a MIDI file up to 16 MB.");
}

/** Decode the wire events, retaining physical key-up times. */
export function readMidi(input: ArrayBuffer | Uint8Array): Piece {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  checkMidiSize(bytes.length);
  const file = new Reader(bytes);
  const header = file.chunk("MThd");
  const format = header.uint(2), count = header.uint(2), ppq = header.uint(2);
  check(format <= 1 && (format === 1 || count === 1) && count > 0,
    "Choose a format 0 or 1 MIDI file.");
  check(ppq > 0 && ppq < 32768, "SMPTE timing is not supported.");
  const events: Event[] = [];
  let end = 0;
  for (let i = 0; i < count; i++) end = Math.max(end, readTrack(file.chunk("MTrk"), events));
  events.sort((a, b) => a.tick - b.tick);

  const notes: Note[] = [];
  const held = new Map<number, Note[]>();
  const pedals: PedalEvent[] = [];
  let tick = 0, time = 0, period = 0.5;
  for (const [order, e] of events.entries()) {
    time += (e.tick - tick) * period / ppq;
    tick = e.tick;
    if (e.type === "tempo") {
      period = e.micros / 1e6;
    } else if (e.type === "pedal") {
      pedals.push({ time, pedal: e.pedal, value: e.value, channel: e.channel, order });
    } else {
      const key = e.channel * 128 + e.pitch;
      if (e.type === "on") {
        const note: Note = { pitch: e.pitch, velocity: e.velocity, start: time, stop: Infinity,
          channel: e.channel, order };
        notes.push(note);
        if (!held.has(key)) held.set(key, []);
        const queue = held.get(key)!;
        check(queue.length < 256, "Too many overlapping notes on one key.");
        queue.push(note);
      } else {
        const note = held.get(key)?.shift();
        if (!note) continue;
        note.stop = time;
        note.releaseOrder = order;
      }
    }
  }
  const duration = time + (end - tick) * period / ppq;
  for (const note of notes) note.stop = Math.min(note.stop, duration);
  const sounding = notes.filter(note => note.stop > note.start);
  check(sounding.length > 0, "No playable notes in this MIDI file.");
  return { notes: sounding, duration, pedals };
}

/** Read a format 0 or 1 Standard MIDI File. Stop includes any pedal hold. */
export function parseMidi(input: ArrayBuffer | Uint8Array): Piece {
  const piece = readMidi(input);
  return piece.pedals?.length ? includePedalHolds(piece, perform(piece)) : piece;
}

// Reuse the performance compiled for playback, keeping the public notes separate.
export function includePedalHolds(piece: Piece, played: Performance): Piece {
  if (!piece.pedals?.length) return piece;
  for (const [i, n] of piece.notes.entries()) {
    if (played.notes[i].stop > (n.keyUp ?? n.stop)) {
      n.keyUp ??= n.stop;
      n.stop = played.notes[i].stop;
    }
  }
  return piece;
}
