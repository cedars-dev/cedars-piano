import { damperGate, type Instrument } from "./instrument.js";
import { checkChannel, combined, pedalFor, PedalBoard, type Pedal } from "./pedals.js";

type Press = { pitch: number; channel: number; release: () => void };

export class LiveKeyboard {
  private boards = Array.from({ length: 16 }, () => new PedalBoard());
  private down = new Set<Press>();
  private bus?: ReturnType<Instrument["connect"]>;
  private detach?: () => void;
  private generation = 0;
  private held = new Map<number, (() => void)[]>();

  constructor(private audio: () => Instrument) {}

  get pedals() { return combined(this.boards.map(b => b.state)); }
  get pitches() { return Array.from(this.down, press => press.pitch); }

  setPedal(pedal: Pedal, value: number, channel: number) {
    checkChannel(channel);
    this.boards[channel].set(pedal, value);
  }

  // Register the key synchronously. A pedal or note-off can arrive while its
  // first sample is still being decoded, especially on a hardware keyboard.
  press(pitch: number, velocity: number, channel: number, duration?: number) {
    checkChannel(channel);
    const board = this.boards[channel];
    const audio = this.audio();
    const ctx = audio.context;
    const generation = this.generation;
    const key = { pitch, velocity, soft: board.state.soft >= 64, sustain: board.state.sustain };
    let depth = 127;
    let update: ((value: number) => void) | undefined;
    const mechanism = board.press(value => {
      depth = value;
      update?.(value);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const press = { pitch, channel, release: () => {
      clearTimeout(timer);
      if (this.down.delete(press)) mechanism.release();
    } };
    this.down.add(press);
    const forget = () => {
      clearTimeout(timer);
      this.down.delete(press);
      mechanism.forget();
      // A device may never send a note-off for a voice that expired or failed.
      const queue = this.held.get(channel * 128 + pitch);
      const index = queue?.indexOf(press.release) ?? -1;
      if (queue && index >= 0) queue.splice(index, 1);
    };

    const ready = Promise.all([audio.start([key]), ctx.resume()]).then(() => {
      if (generation !== this.generation) return;
      this.bus ??= audio.connect();
      const { gate, set } = damperGate(ctx, this.bus.out, pitch);
      const end = audio.sound(audio.sampleFor(key), gate, key, ctx.currentTime, 30, { onend: forget });
      if (duration !== undefined) timer = setTimeout(press.release, duration * 1000);
      update = value => {
        set(value, ctx.currentTime);
        if (!value) setTimeout(() => { end(); gate.disconnect(); }, 600);
      };
      if (depth !== 127) update(depth);
    }).catch(error => {
      forget();
      throw error;
    });
    return { ready, release: press.release };
  }

  reset() {
    this.generation++;
    for (const press of this.down) press.release();
    this.held.clear();
    for (const board of this.boards) board.reset();
    this.bus?.silence();
    this.bus = undefined;
  }

  attach(input: MIDIInput, onError: (error: unknown) => void) {
    this.detach?.();
    const held = this.held;
    const message = (event: MIDIMessageEvent) => {
      if (!event.data || event.data.length < 3) return;
      const [status, key, value] = event.data;
      if (key > 127 || value > 127) return;
      const type = status & 0xf0, channel = status & 15, id = channel * 128 + key;
      if (type === 0x90 && value) {
        const press = this.press(key, value, channel);
        if (!held.has(id)) held.set(id, []);
        held.get(id)!.push(press.release);
        press.ready.catch(onError);
      } else if (type === 0x80 || type === 0x90) {
        held.get(id)?.shift()?.();
      } else if (type === 0xb0) {
        const pedal = pedalFor(key);
        if (pedal) this.setPedal(pedal, value, channel);
        if (key === 120 || key === 123) {
          for (const [number, releases] of held) {
            if (number >> 7 !== channel) continue;
            for (const release of releases) release();
            held.delete(number);
          }
        }
        if (key === 120 || key === 121) {
          this.setPedal("sustain", 0, channel);
          this.setPedal("sostenuto", 0, channel);
          this.setPedal("soft", 0, channel);
        }
      }
    };
    const change = () => {
      if (input.state === "disconnected") detach();
    };
    const detach = () => {
      if (this.detach !== detach) return;
      input.removeEventListener("midimessage", message);
      input.removeEventListener("statechange", change);
      this.detach = undefined;
      this.reset();
    };
    this.detach = detach;
    input.addEventListener("midimessage", message);
    input.addEventListener("statechange", change);
    return detach;
  }

  dispose() {
    if (this.detach) this.detach();
    else this.reset();
  }
}
