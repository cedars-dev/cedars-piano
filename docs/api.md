# Tiny Grand API

## Quickstart

```sh
npm install tiny-grand
```

```js
import { Piano } from "tiny-grand";

const piano = new Piano();
document.querySelector("button").onclick = () => piano.playNote(60); // Middle C
```

`new Piano()` loads middle C first, then the rest of the bank in the background. You can play immediately on a click, tap or key press.

Each new note uses the closest available recording until its exact match is ready. Synth fills in only before the first recording loads. Held notes keep their sound.

## Playback

### Play a MIDI file

```js
await piano.play("/music/prelude.mid");
```

`play(source)` and `load(source)` accept a URL string, `URL`, `File`, `Blob`, `ArrayBuffer`, `Uint8Array` or [custom piece](#playing-a-custom-piece).

To inspect a file before playing, use `load()`.

```js
const { duration } = await piano.load(file);
```

`load()` returns a `Piece` with its duration in seconds, notes and pedal events. It selects the piece and clears the loop without starting playback.

### Playback controls

| Call | Effect |
| --- | --- |
| `await piano.play()` | Start or resume the selected piece. Resolves when playback starts. |
| `piano.pause()` | Pause at the current position. |
| `piano.stop()` | Stop and rewind to the start of the piece or loop. |
| `await piano.preload()` | Optional. Wait for the full sample bank to finish loading. |

### Seek and loop

Repeat a passage at half speed. All times use seconds at the original tempo.

```js
piano.loop = { start: 8, end: 12 };
piano.playbackRate = 0.5;
await piano.play();
```

| Property | Usage |
| --- | --- |
| `piano.currentTime` | Read the position or assign a time to seek. |
| `piano.playbackRate` | Set the speed from `0.25` to `4`. Normal speed is `1`. |
| `piano.loop` | Set a range of at least 0.1 seconds. Omit `end` to loop to the end of the piece. Assign `null` to clear. |
| `piano.duration` | Length in seconds, or `0` before loading. |
| `piano.state` | `"stopped"`, `"loading"`, `"playing"`, `"paused"` or `"ended"`. |

### Playing a custom piece

```js
await piano.play({
  duration: 1,
  notes: [
    { pitch: 60, velocity: 80, start: 0, stop: 0.5 },
    { pitch: 64, velocity: 70, start: 0.5, stop: 1 },
  ],
});
```

A `Piece` needs at least one note with `0 ≤ start < stop ≤ duration`. Optional `pedals` entries take `{ time, pedal, value }`. Notes and pedals default to channel `0`.

`parseMidi(bytes)` reads an `ArrayBuffer` or `Uint8Array` without changing the selection. `piano.setPiece(piece)` selects an existing piece synchronously.

## Live input

### Play a note

```js
await piano.playNote(64, { duration: 1, velocity: 90 });
```

`playNote()` resolves when the note starts. The default duration is 0.5 seconds. Use MIDI pitch `0–127`, velocity `1–127` (default `72`) and channel `0–15` (default `0`).

Use `noteOn()` to hold a note.

```js
const release = await piano.noteOn(60);
```

Call `release()` when you lift the key. Live notes end automatically after 30 seconds.

`piano.liveKeys` lists pressed pitches. `piano.resetLive()` releases all live keys and pedals while playback continues.

### Pedals

`piano.setPedal("sustain", 127)` presses the sustain pedal. Set it to `0` to release. The other pedals are `"soft"` and `"sostenuto"`. Pass a channel as the third argument.

Read `piano.livePedals` for live input and `piano.pedals` for the track.

### Connecting a MIDI keyboard

Unlock audio on a click or tap, then attach the selected [Web MIDI input](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/requestMIDIAccess).

```js
await piano.unlockAudio();
const disconnect = piano.attachMidiInput(input);
```

Call `disconnect()` to detach the keyboard.

## Configuration

```js
const piano = new Piano({ volume: 0.8, reverb: 0.5 });
```

| Option | Default | Effect |
| --- | --- | --- |
| `volume` | `1` | Master volume from `0` to `1`. |
| `reverb` | `1` | Hall level from `0` to `1`. Start at `0` to skip the hall download. |
| `normalize` | `false` | Boost quiet pieces by up to 10 dB. |
| `synthOnly` | `false` | Generate piano and reverb locally. |
| `samples` | [Standard bank](samples.md) | Sample directory path, `URL` or `EmbeddedBank`. |
| `onError` | `console.error` | Handle sample loading, playback and MIDI input errors. |

You can change `piano.volume`, `piano.reverb` and `piano.synthOnly` during playback.

### Using a bundler

Importing from `tiny-grand` includes the [5.74 MB sample bank](samples.md) in your build. To host the bank yourself, import from `tiny-grand/engine` and pass `{ samples: "/audio/piano/" }`.

See [plain HTML setup](../README.md#plain-html) and [sample credits](../README.md#credits-and-licenses).

### Synth-only mode

To exclude recordings from your build, use both the engine import and `synthOnly`.

```js
import { Piano } from "tiny-grand/engine";

const piano = new Piano({ synthOnly: true });
```

## MIDI file support

The player accepts Standard MIDI files up to 16 MiB in formats 0 and 1 with ticks per quarter note. All channels play on the same piano. The player ignores program changes and pitch bend.

## Errors and cleanup

Catch rejected promises where you call the API. A failed `load()` keeps the previous selection. Canceling or replacing a pending load rejects it with `AbortError`.

`await piano.dispose()` stops playback, disconnects MIDI and closes the audio context.
