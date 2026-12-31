import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { transform } from "esbuild";
import { zipSync } from "fflate";
import { renderPlayer } from "./player.mjs";

const { name, version } = JSON.parse(await readFile("package.json", "utf8"));
const base = `${name}-${version}`;
const library = await transform(await readFile("dist/index.js", "utf8"), {
  format: "esm", target: "es2022", minify: true, legalComments: "inline",
});

const files = {
  "index.html": Buffer.from(await renderPlayer({ hosted: true })),
  "dist/index.js": Buffer.from(library.code),
  "README.md": await readFile("docs/release.md"),
  LICENSE: await readFile("LICENSE"),
  NOTICE: await readFile("NOTICE"),
  "samples/credits.txt": await readFile("samples/credits.txt"),
  "samples/bank.json": await readFile("samples/bank.json"),
  "samples/st-pauls.flac": await readFile("samples/st-pauls.flac"),
};

// Use the index and source modules as allowlists. Ignore stale build output
// and unrelated local files in the samples directory.
for (const id of Object.keys(JSON.parse(files["samples/bank.json"]))) {
  if (!/^\d+-\d+$/.test(id)) throw new Error(`Invalid sample ID: ${id}`);
  const path = `samples/${id}.mp3`;
  files[path] = await readFile(path);
}
for (const entry of (await readdir("src")).sort()) {
  if (!entry.endsWith(".ts")) continue;
  const path = "dist/" + entry.replace(/\.ts$/, ".d.ts");
  files[path] = await readFile(path);
}

// ZIP timestamps use local time. Keep identical inputs byte-for-byte stable.
const assets = {
  [base + ".zip"]: zipSync(files, { level: 9, mtime: new Date(1980, 0, 1) }),
  [base + ".min.js"]: files["dist/index.js"],
};
await mkdir("build/release", { recursive: true });
const sums = [];
for (const [file, bytes] of Object.entries(assets)) {
  await writeFile("build/release/" + file, bytes);
  sums.push(createHash("sha256").update(bytes).digest("hex") + "  " + file);
  console.log(`build/release/${file} (${bytes.length} bytes)`);
}
await writeFile("build/release/SHA256SUMS", sums.join("\n") + "\n");
