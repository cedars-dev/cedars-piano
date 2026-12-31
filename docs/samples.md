# Standard sample bank

The full Standard sample bank is 5.74 MB, including 150 stereo piano recordings, the hall response, bank data and credits.

The recordings are 48 kHz stereo MP3s encoded at 160 kbps. Each of the 30 recorded pitches covers its immediate neighbors, so all 88 keys stay within one semitone of a recording.

Each pitch has five recorded strikes, centered on MIDI velocities 20, 52, 68, 84 and 116. The middle three are closer together for finer control at moderate dynamics. The player loads one recording per strike and adjusts its level and tone for the exact velocity. At a midpoint it uses the softer recording.

The bank keeps longer recordings in the bass, where the strings ring longer. Each recording has its own loop length. During preparation we find matching waveforms in both channels and smooth changes in volume that would repeat on a held note. The engine combines recorded attacks with coupled strings synthesized from measured partials, sympathetic resonance, register-dependent release envelopes and a stereo hall response.

The player mixes the piano with a stereo convolution of the same signal. The 76 KB impulse response contains only the hall reflections, so the attack comes through once. Both live keys and MIDI playback use this reverb. With `reverb: 0` the player skips the hall download, decoding and convolution. Pausing or stopping fades the piano input and lets existing reflections ring out. Resuming, seeking or selecting another piece clears the previous reflections. A seek reconstructs the decay of any held notes.

The player balances each recorded attack in stereo at decode time. The `trim` and `dryTrim` values in `bank.json` even out adjacent keys with reverb at 1 and 0. For intermediate levels the player interpolates these adjustments in decibels. Across the wider gaps between strikes, `velocityTrim` compensates for the change in volume caused by the tone filter.

## Checking the sound

`npm run test:browser` uses an installed copy of Chrome. Set `CHROME_PATH` to use another Chromium executable. With the network disabled, the test decodes every sample, measures pedal effects and hall decay after pause and stop, simulates a MIDI keyboard and checks playback, loops, local files and responsive layout.

`npm run test:voicing` renders isolated strikes with and without the hall at 44.1 and 48 kHz and compares weighted levels over the first 180 ms. It checks adjacent keys and both sides of the wider velocity transitions at 36–37 and 100–101. After changing the signal path, build the demo and run `node scripts/voicing.mjs --write` to update the gain offsets. Run the check again and listen to the result.

## Rebuild Standard from the original recordings

The checked-in files are ready to play. To rebuild them, unpack the 48 kHz, 24-bit [Stage Lid ORTF](https://archive.org/details/bitKlavierGrand_StageLidORTF_48k24b) and [Lip Cardioid](https://archive.org/details/bitKlavierGrand_LipCardioid_48k24b) WAVs. Build the command-line encoder from [FLAME](https://github.com/marcoarment/flame/tree/7f495df1fab3872e51bdd28ddcdc6dec3a5777c1). The encoder only runs during sample preparation.

Run these commands from the project root with uv, npm and Chrome installed. Supply the two directories containing the WAVs and the path to the FLAME executable. This replaces the piano recordings and manifest. Keep the hall file in place.

```sh
uv run scripts/standard.py /path/to/StageLidORTF /path/to/LipCardioid --flame /path/to/flame/lame/frontend/lame --output samples
npm run demo
node scripts/voicing.mjs --write
npm run test:voicing
npm run test:browser
npm test
```
