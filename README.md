# Tiny Grand

Tiny Grand is a sampled grand piano for the browser. Play MIDI files, loop a passage at half speed, or play along on a MIDI keyboard.

The library uses Web Audio, includes about 12 MB of samples, and has no runtime dependencies.

[Play the online demo](https://dohyeondk.github.io/tiny-grand)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/player-dark.png">
  <img src="docs/player.png" alt="Tiny Grand playing Merry Christmas Mr. Lawrence, with falling notes and highlighted keys">
</picture>

## Try the offline demo

You’ll need Node.js 22 or newer and npm.

```sh
git clone https://github.com/dohyeondk/tiny-grand.git
cd tiny-grand
npm ci
npm run demo
```

`npm run demo` creates a standalone `build/demo.html`. Open it in your browser to play the on-screen keys offline.

To play a [MIDI file](docs/api.md#midi-file-support), click **Open MIDI** to choose a `.mid` or `.midi` file, or drop it onto the page. Then press **Play**. Your file stays on your device.

- Press **Space** to play or pause and **←** or **→** to skip five seconds.
- Open **Loop** and use **Set A** and **Set B** to mark a passage.
- Play along with **A S D F G H J K** for white keys and **W E T Y U** for black keys.
- Press **Z** to move down an octave or **X** to move up. A blue line marks the current range.
- Choose **Samples** for the recorded piano or **Synth** for synthesized sound.
- Press **?** to see shortcuts. To connect a MIDI keyboard, choose **Enable MIDI input** in that dialog and allow access when prompted.

## Use the library

Install Tiny Grand from GitHub with Git and Node.js 22 or newer.

```sh
npm install dohyeondk/tiny-grand
```

Import the piano in your browser code. Your [bundler](docs/api.md#using-a-bundler) copies the recordings into the build. The browser fetches them as you play.

```js
import { Piano } from "tiny-grand";

const piano = new Piano();
document.addEventListener("click", () => piano.playNote(60));
```

For [synth-only apps](docs/api.md#synth-only-mode), import from `tiny-grand/engine` to leave the recordings out of the build.

### Plain HTML

Serve `dist/` and `samples/` from `node_modules/tiny-grand/` alongside this `index.html`.

```html
<input type="file" accept=".mid,.midi" id="file">
<button id="stop">Stop</button>
<a href="./samples/credits.txt">Piano and reverb credits (CC BY 4.0)</a>

<script type="module">
  import { Piano } from "./dist/index.js";

  const piano = new Piano();
  document.querySelector("#file").onchange = async event => {
    const file = event.target.files[0];
    if (file) await piano.play(file);
  };
  document.querySelector("#stop").onclick = () => piano.stop();
</script>
```

Choosing a file starts playback while samples load. By default, the piano shifts the closest loaded recording to the requested pitch. It uses synthesis only until the first recording is ready.

For a synth-only player, use `new Piano({ synthOnly: true })`, serve just `dist/` and omit the sample credits link. If you let users switch to recordings, see [Credits and licenses](#credits-and-licenses).

Set `piano.reverb = 0.5` during playback to match the demo’s reverb. Use `new Piano({ reverb: 0 })` to start dry and skip the hall download.

See the [API guide](docs/api.md) for bundler setup, playback controls, custom pieces, and Web MIDI.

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
