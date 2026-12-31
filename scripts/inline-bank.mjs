import { readFile } from "node:fs/promises";

// Runs before the async player module. A seek or live key can request a
// recording that the HTML parser hasn't reached yet.
function install() {
  const files = {};
  const pending = new Map();
  let ready;
  function waitForSample(id) {
    if (!pending.has(id)) {
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      pending.set(id, { promise, resolve });
    }
    return pending.get(id).promise;
  }
  window.pianoBank = {
    bank: {}, files, waitForSample,
    ready: new Promise(done => { ready = done; }),
  };
  window.addSamples = batch => {
    if (batch.bank) {
      Object.assign(window.pianoBank, batch);
      ready();
      return;
    }
    for (const [id, data] of Object.entries(batch)) {
      files[id] = data;
      pending.get(id)?.resolve(data);
      pending.delete(id);
    }
  };
  document.addEventListener("DOMContentLoaded", () => {
    // A truncated document must fail like a missing file instead of hanging.
    ready();
    for (const { resolve } of pending.values()) resolve();
    delete window.pianoBank.waitForSample;
    delete window.addSamples;
  }, { once: true });
}

export async function inlineBank(html) {
  const bank = JSON.parse(await readFile("samples/bank.json", "utf8"));
  const hall = await readFile("samples/st-pauls.flac", "base64");
  // A standalone HTML file arrives in a fixed order. Put the middle
  // register and moderate dynamics first, then work out toward the edges.
  const priority = id => {
    const [pitch, layer] = id.split("-").map(Number);
    return Math.abs(pitch - 60) + 6 * Math.abs(layer - 9);
  };
  const ids = Object.keys(bank).sort((a, b) => priority(a) - priority(b));
  const samples = await Promise.all(ids.map(async id =>
    [id, await readFile(`samples/${id}.mp3`, "base64")]));
  const chunks = [`<script>addSamples(${JSON.stringify({ bank, hall })})</script>`];
  for (let i = 0; i < samples.length; i += 2) {
    const batch = Object.fromEntries(samples.slice(i, i + 2));
    chunks.push(`<script>addSamples(${JSON.stringify(batch)})</script>`);
  }
  const setup = `<script>(${install})()</script>`;
  return html.replace("<!-- BANK -->", () => setup).replace("<!-- SAMPLES -->", () => chunks.join("\n"));
}
