import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { unzipSync } from "fflate";
import * as original from "../dist/index.js";

const { name, version } = JSON.parse(await readFile("package.json", "utf8"));
const base = `${name}-${version}`;
const release = file => readFile("build/release/" + file);
const archive = await release(base + ".zip");
const library = await release(base + ".min.js");
const files = unzipSync(archive);
const data = path => Buffer.from(files[path]);

test("checksums cover both downloads and the module matches the public API", async () => {
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  assert.equal((await release("SHA256SUMS")).toString(),
    `${hash(archive)}  ${base}.zip\n${hash(library)}  ${base}.min.js\n`);
  assert.deepEqual(data("dist/index.js"), library);
  const min = await import(`../build/release/${base}.min.js`);
  assert.deepEqual(Object.keys(min), Object.keys(original));
  assert.deepEqual(Object.getOwnPropertyNames(min.Piano.prototype),
    Object.getOwnPropertyNames(original.Piano.prototype));
  assert.deepEqual(data("dist/index.d.ts"), await readFile("dist/index.d.ts"));
  assert.ok(library.length < (await readFile("dist/index.js")).length);
});

test("hosted player references the included bank and retains the notices", async () => {
  const html = data("index.html").toString();
  assert.match(html, /"\.\/samples"/);
  assert.match(html, /href="\.\/samples\/credits.txt"/);
  assert.doesNotMatch(html, /addSamples\(|window\.pianoBank|<!-- (BANK|SAMPLES) -->/);
  const license = data("LICENSE").toString().trim();
  assert.ok(library.includes(license) && html.includes(license));
  const bank = JSON.parse(data("samples/bank.json"));
  const paths = ["LICENSE", "NOTICE", "samples/credits.txt", "samples/bank.json", "samples/st-pauls.flac",
    ...Object.keys(bank).map(id => `samples/${id}.mp3`)];
  for (const path of paths) assert.deepEqual(data(path), await readFile(path), path);
  assert.deepEqual(Object.keys(files).filter(path => /\.(br|gz)$/.test(path)), []);
});
