import { mkdir, writeFile } from "node:fs/promises";
import { renderPlayer } from "./player.mjs";

await mkdir("build", { recursive: true });
await writeFile("build/demo.html", await renderPlayer());
console.log("Open build/demo.html in your browser.");
