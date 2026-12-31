# /// script
# dependencies = ["numpy==2.6.0", "scipy==1.18.1", "soundfile==0.14.0"]
# ///
"""Prepare Standard from the 48 kHz bitKlavier Grand WAVs. See README.md."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import io
import json
from pathlib import Path
import subprocess

import numpy as np
from scipy import signal
from scipy.ndimage import gaussian_filter, uniform_filter1d
import soundfile as sf

RATE = 48000
ROOTS = range(21, 109, 3)
LAYERS = range(3, 16, 2)


def db(x):
    return 20 * np.log10(np.maximum(1e-10, x))


def rms(x):
    return np.sqrt(np.mean(x ** 2))


def read(folder, pitch, layer, frames):
    note = ("C", "D#", "F#", "A")[pitch % 12 // 3] + str(pitch // 12 - 1)
    path = folder / f"{note}v{layer}.wav"
    x, rate = sf.read(path, frames=frames)
    if rate != RATE or x.shape != (frames, 2):
        raise ValueError(f"Expected {frames} frames of 48 kHz stereo at {path}")
    return x / rms(x[:9600])


def lag(pairs, radius):
    # Compare the waveform and its first difference so that both the
    # body of a note and the attack influence alignment.
    score = np.zeros(2 * radius + 1)
    for a, b in pairs:
        for x, y, weight in [(a, b, .65), (np.diff(a), np.diff(b), .35)]:
            c = signal.correlate(x, y)
            score += weight * c[len(y)-1-radius:len(y)+radius] / (rms(x) * rms(y) * len(x))
    distance = np.abs(np.arange(-radius, radius+1)) / radius
    return np.argmax(score / len(pairs) - .08 * distance) - radius


def align(a, b, shift):
    if shift:
        delayed = b if shift > 0 else a
        delayed[abs(shift):] = delayed[:-abs(shift)]
        delayed[:abs(shift)] = 0


def recordings(args, pitch):
    # Read enough of each strike for the longest loop in its register.
    frames = int(RATE * (3 if pitch < 48 else 2.6 if pitch <= 69 else 1.89 if pitch <= 78 else 1.44))
    lip, stage = [[read(mic, pitch, v, frames) for v in LAYERS] for mic in [args.lip, args.stage]]
    for mic in [lip, stage]:
        channels = [x[:9600].T for x in mic]
        # Use one channel delay per pitch across all seven strikes. This
        # stabilizes the stereo image as the player switches dynamics.
        if np.median([np.corrcoef(pair)[0, 1] for pair in channels]) < .25:
            shift = lag(channels, 58)
            for x in mic:
                align(x[:, 0], x[:, 1], shift)
    # The two mic pairs were trimmed separately for each strike.
    for a, b in zip(lip, stage):
        align(a, b, lag([(a[:9600].mean(axis=1), b[:9600].mean(axis=1))], 80))
        yield a + .72 * b


def mix(x, pitch, layer):
    x = signal.sosfilt(signal.butter(2, 22, fs=RATE, btype="highpass", output="sos"), x, axis=0)
    # Reduce drift towards one speaker, retaining the stereo image.
    # Set the nominal level before calibrating all 88 keys in the browser.
    x /= np.maximum(1e-8, np.std(x[:9600], axis=0)) ** .75
    target = -25.5 + (layer - 9) * 1.68 - .085 * max(0, 59 - pitch) - .15 * max(0, pitch - 81)
    return x * 10 ** (target / 20) / rms(x[:8640])


def sustain(x, pitch, layer):
    # Keep more of the real decay where the strings ring longest.
    duration = np.interp(pitch, [21, 45, 63, 75, 87, 108], [2.75, 2.36, 1.95, 1.51, .99, .80])
    duration += .08 if layer in (7, 9, 11) else -.125 if layer in (3, 15) else -.075
    stop = round(RATE * duration)
    start = round(stop * .57)
    cross = round(stop * .13)
    # Choose a loop length where both channels agree in phase. Measure
    # correlation over the whole overlap rather than matching one zero.
    radius = round(RATE * .025)
    head = x[start-cross:start]
    search = x[stop-cross-radius:stop+radius]
    energy = np.cumsum(np.r_[0, (search ** 2).sum(axis=1)])
    energy = energy[cross:] - energy[:-cross]
    dot = sum(signal.correlate(a, b, mode="valid") for a, b in zip(search.T, head.T))
    corr = dot / np.sqrt(np.maximum(1e-18, energy * (head ** 2).sum()))
    best = np.argmax(corr)
    stop += best - radius
    minimum = np.interp(pitch, [21, 60, 78, 108], [2, 3, 7, 16])
    slope = np.clip(db(rms(head) / rms(x[stop-cross:stop])) * RATE / (stop - start), minimum, 26)
    x[start:stop] *= 10 ** ((slope / (20 * RATE)) * np.arange(stop-start)[:, None])
    # Compensate the overlap for correlated recordings. Repeat the loop
    # start beyond the seam to protect the join from codec padding.
    w = .5 - .5 * np.cos(np.linspace(0, np.pi, cross, endpoint=False)[:, None])
    scale = np.sqrt((1-w)**2 + w**2 + 2 * w * (1-w) * max(0, corr[best]))
    x[stop-cross:stop] = (x[stop-cross:stop] * (1-w) + head * w) / scale
    # Smooth the slow swells that would otherwise repeat at every wrap.
    # Measure power on a circle so gain and its slope match at the seam.
    power = (x[start:stop] ** 2).mean(axis=1)
    local = uniform_filter1d(power, 2880, mode="wrap")
    local = uniform_filter1d(local, 1920, mode="wrap")
    correction = np.clip(10 * np.log10(power.mean() / np.maximum(local, 1e-16)), -5, 5)
    gain = 10 ** (.76 * correction / 20)
    x[start:stop] *= gain[:, None]
    x[start-cross:start] *= 1 + w * (gain[-cross:, None] - 1)
    x = x[:stop+1440]
    x[stop:] = x[start:start+1440]
    x[-720:] *= np.linspace(1, 0, 720)[:, None]
    return x, start / RATE, stop / RATE, round(float(slope), 3)


def modes(x, fundamental):
    """Fit the strongest partials, retaining the level and phase in each channel."""
    n = 65536
    length = round(RATE * np.clip(36 / fundamental, .23, .55))
    window = np.hanning(length)
    y = x[:length]
    fft = np.fft.rfft(y * window[:, None], n, axis=0)
    power = np.sum(abs(fft) ** 2, axis=1)
    result = []
    for harmonic in range(1, 12):
        expected = fundamental * harmonic
        if expected > 6600:
            break
        # Allow for increasing inharmonicity. Interpolate between FFT bins.
        # The stretched treble reaches 4337 Hz at C8, outside the usual window.
        upper = .045 if fundamental > 2700 else .015
        width = min(.29 * fundamental, expected * (upper + .0005 * harmonic ** 2))
        lo = round(expected * .987 * n / RATE)
        hi = round((expected + width) * n / RATE)
        i = np.argmax(power[lo:hi]) + lo
        left, peak, right = np.log(power[i-1:i+2] + 1e-16)
        delta = np.clip((left - right) / (2 * (left + right - 2 * peak)), -.5, .5)
        phase = np.angle(fft[i]) - np.pi * delta * length / n
        magnitude = abs(fft[i]) * 2 / np.sum(window)
        if rms(magnitude) >= .016 * rms(y):
            result.append([round(float((i + delta) * RATE / n), 3),
                           *(round(float(t), 6) for t in magnitude),
                           *(round(float(t), 3) for t in phase)])
    return sorted(result, key=lambda m: -m[1]**2 - m[2]**2)[:7]


def encode(args, pitch, layer, recording):
    x = mix(recording, pitch, layer)
    x, start, end, slope = sustain(x, pitch, layer)
    norm = np.max(abs(x)) / .8
    if len(x) < round(end * RATE) + 1440:
        raise ValueError(f"Short loop at {pitch}-{layer}")
    wav = io.BytesIO()
    sf.write(wav, x / norm, RATE, format="WAV", subtype="PCM_24")
    path = args.output / f"{pitch}-{layer}.mp3"
    subprocess.run([args.flame, "--silent", "--cbr", "-b", "256", "-", path],
                   input=wav.getvalue(), check=True)
    decoded, rate = sf.read(path)
    if rate != RATE or decoded.shape != x.shape or np.max(abs(decoded)) >= 1:
        raise ValueError(f"Invalid encoded sample {path}")
    fundamental = 440 * 2 ** ((pitch - 69) / 12)
    model = dict(start=start, end=end, slope=slope, norm=round(float(norm), 7),
                 modes=modes(decoded * norm, fundamental), gain=0)
    attack = decoded[:8640]
    hpf = signal.butter(2, np.clip(fundamental * 2.6, 1100, 3400), fs=RATE,
                        btype="highpass", output="sos")
    brightness = db(rms(signal.sosfilt(hpf, attack, axis=0)) / rms(attack))
    return model, brightness


def build(args):
    args.output.mkdir(exist_ok=True, parents=True)
    pairs = [(p, v) for p in ROOTS for v in LAYERS]
    def prepare(pitch):
        return [encode(args, pitch, v, x) for v, x in zip(LAYERS, recordings(args, pitch))]

    with ThreadPoolExecutor(5) as pool:
        rows = [row for group in pool.map(prepare, ROOTS) for row in group]
    # Ease outliers while retaining the change in color as the hammer
    # strikes harder. The highest notes have few partials above the cutoff.
    levels = np.array([r[1] for r in rows]).reshape(len(ROOTS), len(LAYERS))
    offsets = gaussian_filter(levels, (1.1, .55)) - levels
    bank = {}
    for (pitch, layer), (model, _), offset in zip(pairs, rows, offsets.flat):
        weight = np.interp(pitch, [21, 75, 90], [.8, 1.1, 0])
        model["tone"] = round(float(np.clip(weight * offset, -2, 2)), 2)
        bank[f"{pitch}-{layer}"] = model
    (args.output / "bank.json").write_text(json.dumps(bank, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", type=Path)
    parser.add_argument("lip", type=Path)
    parser.add_argument("--flame", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    build(parser.parse_args())
