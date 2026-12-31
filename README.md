# Tiny Grand

Tiny Grand is a sampled grand piano for the browser. Play MIDI files, loop a passage at half speed, or play along on a MIDI keyboard.

The [5.74 MB sample bank](docs/samples.md) covers all 88 keys with 150 stereo recordings. The library uses Web Audio and has no runtime dependencies.

[Play the online demo](https://dohyeondk.github.io/tiny-grand) · [API guide](docs/api.md) · [Offline demo](#try-the-offline-demo)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/player-dark.png">
  <img src="docs/player.png" alt="Tiny Grand playing Merry Christmas Mr. Lawrence, with falling notes and highlighted keys">
</picture>

## Use the library

```sh
npm install tiny-grand
```

```js
import { Piano } from "tiny-grand";

const piano = new Piano();
document.querySelector("button").onclick = () => piano.playNote(60); // Middle C
```

Create the piano when the page opens. It loads middle C first, then the rest of the bank in the background. Start audio on a click, tap or key press.

### Play a MIDI file

Pass a URL or a browser `File` to `play()`.

```js
await piano.play("/music/prelude.mid");
```

Use `load()` to select a piece without starting playback. This example loops from 8 to 12 seconds at half speed.

```js
await piano.load("/music/prelude.mid");
piano.loop = { start: 8, end: 12 };
piano.playbackRate = 0.5;
await piano.play();
```

See the [API guide](docs/api.md) for playback controls, live input, custom pieces and configuration.

### Using a bundler

Your [bundler](docs/api.md#using-a-bundler) copies the recordings into your build. To leave them out, use [synth-only mode](docs/api.md#synth-only-mode).

### Plain HTML

Serve `dist/` and `samples/` from `node_modules/tiny-grand/` alongside your HTML file. In `<script type="module">`, use this import.

```js
import { Piano } from "./dist/index.js";
```

Include a link to the [sample credits](#credits-and-licenses) as shown in the [complete HTML example](docs/release.md#use-the-library).

```html
<a href="./samples/credits.txt">Piano and reverb credits (CC BY 4.0)</a>
```

For synthesized sound only, use `new Piano({ synthOnly: true })`. You can omit `samples/` and the credits link.

## Try the offline demo

You’ll need Node.js 22 or newer and npm.

```sh
git clone https://github.com/dohyeondk/tiny-grand.git
cd tiny-grand
npm ci
npm run demo
```

`npm run demo` embeds the player and the full sample bank in `build/demo.html` (about 7.7 MB).

Open the file in your browser. Drop a [MIDI file](docs/api.md#midi-file-support) onto the page or choose **Open MIDI**, then press **Play**. Your file stays on your device.

- Press **Space** to play or pause and **←** or **→** to skip five seconds.
- Open **Loop** and use **Set A** and **Set B** to mark a passage.
- Play the white keys with **A S D F G H J K** and the black keys with **W E T Y U**. Press **Z** or **X** to change octaves.
- Choose **Samples** for the recorded piano or **Synth** for synthesized sound.
- Press **?** to see shortcuts. To connect a MIDI keyboard, choose **Enable MIDI input** in that dialog.

## Development

- `npm test` builds the library and runs unit tests.
- `npm run test:browser` tests the offline player in Chrome.
- `npm run test:voicing` checks levels across all 88 keys.
- `npm pack` builds an installable package with samples and TypeScript types.
- `npm run build:release` writes the [web player ZIP](docs/release.md), standalone minified ES module, and SHA-256 checksums to `build/release/`.

Pushes to `main` update the demo on GitHub Pages after tests pass. See the [release guide](.github/RELEASING.md) for publishing to npm and GitHub Releases.

See the [sample bank guide](docs/samples.md) to check the sound or rebuild Standard from the original recordings.

## Credits and licenses

You can use Tiny Grand in commercial and closed-source apps. **What you distribute determines which credits you need.**

Keep the [MIT copyright and permission notice](LICENSE) with copies of the engine. Both JavaScript builds include it. If your bundler strips it, include `LICENSE` in your app’s third-party notices.

The bundled recordings and bank data use [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Credit the sources you publicly serve or distribute. [Private use](https://creativecommons.org/faq/#do-i-always-have-to-attribute-the-creator-of-the-licensed-material) needs no public credit.

| What you ship | Sample credits to include |
| --- | --- |
| `synthOnly: true` without `samples/` | None. The engine generates both notes and convolution reverb locally. |
| Piano recordings or `bank.json` | [The bitKlavier Grand](https://bitklavier.com/the-bitklavier-grand/) |
| Recorded hall response (`st-pauls.flac`), even with synthesized notes | [MAIR Library](https://github.com/APL-Huddersfield/MAIR-Library-and-Renderer) |
| Full sample bank or standalone demo | Both, even if Synth is selected or reverb is off. |

**For bundled apps**, include [NOTICE](NOTICE) in your app’s third-party notices. **For plain HTML**, keep [`samples/credits.txt`](samples/credits.txt) with the samples and use the link in the [example above](#plain-html). You can put the link in your app’s Credits or Third-party notices page.

For an offline app, copy the relevant sections of [NOTICE](NOTICE) into your app’s credits. Keep the creators, sources, license links and previous changes. If you modify the assets, describe your changes too.
