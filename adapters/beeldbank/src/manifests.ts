// Write one IIIF Presentation 3 Manifest per harvested Map, from the Footprints Index and the
// per-Map Georeference Annotations already in out/<source>/, plus the Explorer's source.json.
// No network.
// Run:  npm run manifests -w @ime/adapter-beeldbank   (SITE_URL overrides the source's site.url)
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { FootprintsIndex } from "@ime/interchange";
import { loadSource, outDir } from "./config.js";
import { buildManifest } from "./manifest.js";

const SRC = loadSource();
const SITE_URL = process.env.SITE_URL ?? SRC.explorer.site.url;
const OUT = outDir(SRC);
const explorer = { ...SRC.explorer, site: { ...SRC.explorer.site, url: SITE_URL } };

const index: FootprintsIndex = JSON.parse(await readFile(`${OUT}footprints.geojson`, "utf8"));
await mkdir(`${OUT}manifests`, { recursive: true });
await writeFile(`${OUT}source.json`, JSON.stringify(explorer, null, 2));
let ok = 0;
const missing: string[] = [];
for (const f of index.features) {
  let annotation;
  try {
    annotation = JSON.parse(await readFile(`${OUT}${f.properties.annotationUrl}`, "utf8"));
  } catch {
    missing.push(f.properties.id);
    continue;
  }
  await writeFile(`${OUT}manifests/${f.properties.id}.json`, JSON.stringify(buildManifest(f, annotation, SITE_URL, SRC.provider)));
  ok++;
}
console.log(`manifests written : ${ok}/${index.features.length}`);
if (missing.length) console.log(`no annotation     : ${missing.length} (first: ${missing.slice(0, 3).join(", ")})`);
