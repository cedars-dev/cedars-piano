import { readFile } from "node:fs/promises";
import { build, transform } from "esbuild";
import { inlineBank } from "./inline-bank.mjs";

const read = path => readFile(path, "utf8");

// Both players use the same UI. Only the offline file embeds the sample bank.
export async function renderPlayer({ hosted = false } = {}) {
  const { outputFiles } = await build({
    entryPoints: ["demo/main.js"], format: "esm", target: "es2022", bundle: true, minify: true, write: false,
    outfile: "demo.js", legalComments: "external",
    define: hosted ? { "window.pianoBank": '"./samples"' } : {},
  });
  const app = outputFiles.find(file => file.path.endsWith(".js"));
  const legal = outputFiles.find(file => file.path.endsWith(".LEGAL.txt"));
  const credits = await read("samples/credits.txt");
  if (legal.text.includes("-->") || /<\/script/i.test(credits)) throw new Error("Cannot safely embed the notices");

  let html = await read("demo/index.html");
  let css = await read("demo/style.css");
  if (hosted) {
    css = (await transform(css, { loader: "css", minify: true })).code;
    html = html.replace("<!-- BANK -->", "").replace("<!-- SAMPLES -->", "").replace(/>\s+</g, "><");
  }
  html = html
    .replace("/* CSS */", () => css)
    .replace("<!-- NOTICES -->", () => "<!--\n" + legal.text + "-->")
    .replace("<!-- SAMPLE CREDITS -->", () => credits)
    .replace("{{CREDITS_URL}}", hosted ? "./samples/credits.txt"
      : "https://github.com/dohyeondk/tiny-grand/blob/main/samples/credits.txt")
    .replace("/* APP */", () => app.text);
  return hosted ? html : inlineBank(html);
}
