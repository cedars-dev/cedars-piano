import { readFile } from "node:fs/promises";
import { build } from "esbuild";

const license = (await readFile("LICENSE", "utf8")).trim();
const options = {
  entryPoints: ["src/index.ts"],
  banner: { js: `/*!\n${license}\n*/` },
  bundle: true,
  format: "esm",
  target: "es2022",
};

// Standalone HTML, custom hosts and synth-only apps need no asset imports.
await build({ ...options, outfile: "dist/index.js" });

// Bundlers need a literal URL for each file so they can emit it under a
// hashed name. Resolve only the requested URL, including during SSR.
const bank = JSON.parse(await readFile("samples/bank.json", "utf8"));
const assets = ["bank.json", "st-pauls.flac", ...Object.keys(bank).map(id => id + ".mp3")];
const cases = assets.map(path =>
  `case ${JSON.stringify(path)}: return new URL(${JSON.stringify("../samples/" + path)}, import.meta.url).href;`
);
await build({
  ...options,
  outfile: "dist/bundled.js",
  plugins: [{
    name: "sample-urls",
    setup(builder) {
      builder.onLoad({ filter: /[/\\]sample-url\.ts$/ }, () => ({
        contents: `export function sampleUrl(path) {
          switch (path) { ${cases.join("\n")} }
          throw new Error("Unknown piano asset: " + path);
        }`,
      }));
    },
  }],
});
