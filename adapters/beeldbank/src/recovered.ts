// Swap in Recovered Annotations: annotations on the original scan (not the warped GeoJP2), made by
// spike/gcp_match.py from a match between the two. Copies every one that parses over
// out/<source>/annotations/<assetId>.json; a Map without one keeps its harvested annotation on the warp.
// Run after harvest, before manifests:
//   RECOVERED=out/v2/annotations npm run recovered -w @ime/adapter-beeldbank
import { readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseAnnotation } from "@allmaps/annotation";
import type { FootprintsIndex } from "@ime/interchange";
import { loadSource, outDir } from "./config.js";

const SRC = loadSource();
const OUT = outDir(SRC);
if (!process.env.RECOVERED) throw new Error("set RECOVERED to the folder with recovered annotations");
const DIR = resolve(process.env.RECOVERED);

const index: FootprintsIndex = JSON.parse(await readFile(`${OUT}footprints.geojson`, "utf8"));
const have = new Set(await readdir(DIR));
let swapped = 0;
const bad: string[] = [];
for (const f of index.features) {
  const file = f.properties.annotationUrl.split("/").pop()!;
  if (!have.has(file)) continue;
  const text = await readFile(`${DIR}/${file}`, "utf8");
  try {
    parseAnnotation(JSON.parse(text));
  } catch {
    bad.push(file);
    continue;
  }
  await writeFile(`${OUT}${f.properties.annotationUrl}`, text);
  swapped++;
}
console.log(`recovered swapped in : ${swapped}/${index.features.length}`);
console.log(`kept on the warp     : ${index.features.length - swapped}`);
if (bad.length) console.log(`did not parse        : ${bad.length} (first: ${bad.slice(0, 3).join(", ")})`);
