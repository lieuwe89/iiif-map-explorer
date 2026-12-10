// Per-Source settings for this Memorix (Vitec) adapter: sources/<id>.json, chosen with SOURCE.
// Everything archive-specific lives in that file; the code below it is shared by every Source.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { SourceConfig } from "@ime/interchange";

export interface MemorixSource {
  id: string;
  memorix: {
    /** Mediabank API base, e.g. https://webservices.memorix.nl/mediabank */
    api: string;
    apiKey: string;
    /** IIIF Image API base; an Asset's service is `${iiif}/${assetUuid}`. */
    iiif: string;
    /** Download base; an Asset's GeoJP2 is `${download}/${assetUuid}`. */
    download: string;
    /** Server-side filter for georeferenced Records (`field:value`), or null to scan every Record. */
    georefFilter: string | null;
    /** Metadata field(s) holding the date; with a list, the first one that holds a year wins. */
    dateField: string | string[];
    /** Detail page template; {recordId} and {assetId} are filled in. */
    detailUrl: string;
  };
  provider: { name: string; homepage: string; collection: string; language: string };
  explorer: SourceConfig;
}

const ROOT = fileURLToPath(new URL("../", import.meta.url));

export function loadSource(id = process.env.SOURCE ?? "groningen"): MemorixSource {
  return JSON.parse(readFileSync(`${ROOT}sources/${id}.json`, "utf8"));
}

/** Output folder for one Source: out/<id>/ */
export const outDir = (s: MemorixSource) => `${ROOT}out/${s.id}/`;

export const fill = (tpl: string, vars: Record<string, string>) =>
  tpl.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? `{${k}}`);
