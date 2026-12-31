// Measure what actually comes out of the player, including transposition,
// EQ and reverb. Run with --write to recalibrate Standard.
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";

const write = process.argv.includes("--write");
const bank = JSON.parse(await readFile("samples/bank.json", "utf8"));
// Measure both sides of the two widest gaps between recorded velocities.
const transitions = [36, 100];
const velocityTrims = new Map();
const module = await build({
  entryPoints: ["src/instrument.ts"], format: "esm", bundle: true, write: false,
});
const chrome = await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" });
try {
  const page = await chrome.newPage();
  await page.context().setOffline(true);
  await page.goto(pathToFileURL("build/demo.html").href);
  for (const reverb of [0, 1]) {
    const data = await page.evaluate(async ({ code, write, bank, reverb, transitions }) => {
      const { Instrument, sampleId, dynamics, recordedVelocities } = await import(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
      if (write) for (const m of Object.values(bank)) {
        delete m.trim;
        delete m.dryTrim;
        delete m.velocityTrim;
        m.gain = 0;
      }
      const readings = [];
      const velocities = [...recordedVelocities, ...transitions.flatMap(v => [v, v + 1])];
      for (const rate of [44100, 48000]) {
        for (const velocity of velocities) {
          const keys = Array.from({ length: 88 }, (_, i) => ({ pitch: 21 + i, velocity }));
          const stride = Math.round(rate * 0.9);
          const ctx = new OfflineAudioContext(2, stride * keys.length, rate);
          const ids = new Set(["60-9", ...keys.map(sampleId)]);
          const layer = Object.fromEntries([...ids].map(id => [id, bank[id]]));
          const engine = new Instrument(ctx, { ...window.pianoBank, bank: layer }, 1, reverb);
          await engine.load();
          const bus = engine.connect();
          keys.forEach((key, i) => engine.sound(engine.sampleFor(key), bus.out, key, i * stride / rate, 0.26));
          const audio = await ctx.startRendering();

          // Weight the attack for audibility, then check stereo and a mono sum.
          const meter = new OfflineAudioContext(2, audio.length, rate);
          const source = meter.createBufferSource();
          source.buffer = audio;
          const shelf = meter.createBiquadFilter(), hp = meter.createBiquadFilter();
          shelf.type = "highshelf";
          shelf.frequency.value = 1682;
          shelf.gain.value = 4;
          hp.type = "highpass";
          hp.frequency.value = 38;
          hp.Q.value = -6;
          source.connect(shelf).connect(hp).connect(meter.destination);
          source.start();
          const weighted = await meter.startRendering();
          const left = weighted.getChannelData(0), right = weighted.getChannelData(1);
          keys.forEach((key, i) => {
            let stereo = 0, mono = 0;
            const count = Math.round(rate * 0.18);
            for (let j = i * stride; j < i * stride + count; j++) {
              stereo += (left[j] ** 2 + right[j] ** 2) / 2;
              mono += ((left[j] + right[j]) / 2) ** 2;
            }
            readings.push({ ...key, rate, id: sampleId(key), center: engine.sampleFor(key).velocity, dynamic: dynamics(velocity),
              stereo: 10 * Math.log10(stereo / count), mono: 10 * Math.log10(mono / count) });
          });
        }
      }
      return readings;
    }, { code: module.outputFiles[0].text, write, bank, reverb, transitions });

    if (write) {
      for (const r of data) {
        if (r.velocity === r.center) continue;
        // Compare each transposed strike with itself, removing the intended
        // dynamics. Average the filter's effect across keys, rates and rooms.
        const ref = data.find(x => x.pitch === r.pitch && x.rate === r.rate && x.velocity === r.center);
        const trim = (r.dynamic - ref.dynamic - (r.stereo - ref.stereo)) / (r.velocity - r.center);
        if (!velocityTrims.has(r.id)) velocityTrims.set(r.id, []);
        velocityTrims.get(r.id).push(trim);
      }
      for (const { id, pitch, velocity, dynamic } of data.filter(row => row.rate === 48000 && row.velocity === row.center)) {
        const readings = data.filter(r => r.pitch === pitch && r.velocity === velocity);
        const level = readings.reduce((sum, r) => sum + 0.75 * r.stereo + 0.25 * (r.mono + 2), 0) / readings.length;
        const target = -25.5 - 0.085 * Math.max(0, 59 - pitch) - 0.15 * Math.max(0, pitch - 81);
        const trim = target + dynamic - level;
        const slot = pitch - Number(id.split("-")[0]) + 1;
        (bank[id][reverb ? "trim" : "dryTrim"] ??= [0, 0, 0])[slot] = Math.round(20 * trim) / 20;
      }
    }
    for (const rate of [44100, 48000]) {
      const rows = data.filter(r => r.rate === rate);
      if (!write) {
        for (const r of rows.filter(r => transitions.includes(r.velocity))) {
          const next = rows.find(x => x.pitch === r.pitch && x.velocity === r.velocity + 1);
          const error = next.stereo - r.stereo - (next.dynamic - r.dynamic);
          assert.ok(Math.abs(error) < 0.5, `Key ${r.pitch} at velocity ${r.velocity} deviates by ${error} dB`);
        }
      }
      for (const key of ["stereo", "mono"]) {
        const jumps = rows.flatMap((r, i) => r.pitch === 21 ? [] : [Math.abs(r[key] - rows[i-1][key])]);
        jumps.sort((a, b) => a - b);
        const max = jumps.at(-1);
        console.log(reverb ? "hall" : "dry", rate, key, "adjacent keys, dB · p95", jumps[Math.floor(jumps.length * 0.95)].toFixed(2), "max", max.toFixed(2));
        assert.ok(jumps.every(Number.isFinite));
        if (!write) assert.ok(max < (key === "stereo" ? 1 : 2), "Check the Standard bank calibration.");
      }
    }
  }
  if (write) {
    // Put the level shared by all transpositions into the sample gain.
    // Reserve the trims for the differences between individual keys.
    for (const [id, m] of Object.entries(bank)) {
      const slopes = velocityTrims.get(id);
      if (slopes) m.velocityTrim = Math.round(1000 * slopes.reduce((a, b) => a + b) / slopes.length) / 1000;
      const root = Number(id.split("-")[0]);
      const playable = i => root + i - 1 >= 21 && root + i - 1 <= 108;
      const values = [m.trim, m.dryTrim].flatMap(trim => trim.filter((_, i) => playable(i)));
      m.gain = Math.round(10 * (Math.min(...values) + Math.max(...values))) / 20;
      for (const trim of [m.trim, m.dryTrim]) {
        for (let i = 0; i < 3; i++) {
          trim[i] = playable(i) ? Math.max(-3, Math.min(3, Math.round(20 * (trim[i] - m.gain)) / 20)) : 0;
        }
      }
    }
    await writeFile("samples/bank.json", JSON.stringify(bank) + "\n");
  }
} finally {
  await chrome.close();
}
