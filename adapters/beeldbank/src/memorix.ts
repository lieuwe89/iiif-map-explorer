// Enumerate georeferenced Maps from the Picturae/Memorix (Vitec) Mediabank API.
// With a georefFilter (Groningen: `search_t_gegeorefereerd:ja`, a facet listed in
// /mediabank/config?meta=1) the server narrows the corpus to georeferenced Records; without
// one every Record is paged. The inline isgeotiff check then picks the Asset.
import { fill, type MemorixSource } from "./config.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface GeoMap {
  recordId: string;
  assetId: string;
  /** First non-georeferenced Asset of the Record: the original scan, if there is one. */
  originalAssetId?: string;
  title: string;
  dateStart: number | null;
  dateEnd: number | null;
  width: number;
  height: number;
  centroid: { lat: number; lng: number } | null;
  sourceUrl: string;
}

/** "1860-1880" -> [1860,1880]; "1900" -> [1900,1900]; junk -> [null,null]. */
export function normalizeDate(raw: string | null | undefined): [number | null, number | null] {
  if (!raw) return [null, null];
  const ys = (raw.match(/\d{4}/g) || []).map(Number).filter((y) => y >= 1400 && y <= 2100);
  if (ys.length === 0) return [null, null];
  return [Math.min(...ys), Math.max(...ys)];
}

/** The first of the configured date fields that holds a year, in order of preference. */
export function pickDate(md: Record<string, any>, fields: string | string[]): [number | null, number | null] {
  for (const f of ([] as string[]).concat(fields)) {
    const d = normalizeDate(md[f]);
    if (d[0] != null) return d;
  }
  return [null, null];
}

async function fetchJsonWithRetry(url: string, retries = 4): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url);
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (attempt >= retries) throw e;
      await sleep(1000 * 2 ** attempt);
    }
  }
}

/** One Mediabank record -> a GeoMap, or null when it has no isgeotiff Asset. */
export function toGeoMap(m: any, src: MemorixSource): GeoMap | null {
  const assets: any[] = m.asset || [];
  // ~3% of Groningen Records carry two isgeotiff Assets; sampled pairs share dimensions and
  // map centre (duplicate uploads of the same warp), so the first one suffices.
  const asset = assets.find((a) => a.isgeotiff);
  if (!asset) return null;
  const original = assets.find((a) => !a.isgeotiff);
  const md: Record<string, any> = Object.fromEntries(
    (m.metadata || []).filter((x: any) => x && x.field).map((x: any) => [x.field, x.value]),
  );
  const [dateStart, dateEnd] = pickDate(md, src.memorix.dateField);
  const center = asset.mapdata?.center;
  return {
    recordId: m.id,
    assetId: asset.uuid,
    ...(original ? { originalAssetId: original.uuid } : {}),
    title: m.title || md.title || "(untitled)",
    dateStart,
    dateEnd,
    width: asset.width,
    height: asset.height,
    centroid: center ? { lat: center.lat, lng: center.lng } : null,
    sourceUrl: fill(src.memorix.detailUrl, { recordId: m.id, assetId: asset.uuid }),
  };
}

/** Page the georeferenced Records, taking each one's isgeotiff Asset, until `limit`. */
export async function enumerateGeoreferenced(
  src: MemorixSource,
  limit = Infinity,
  onProgress?: (seen: number, geo: number, pages: number) => void,
): Promise<GeoMap[]> {
  const out: GeoMap[] = [];
  const rows = 1000; // API max
  let page = 1;
  let seen = 0;
  while (out.length < limit) {
    const q = new URLSearchParams({ apiKey: src.memorix.apiKey, rows: String(rows), page: String(page) });
    if (src.memorix.georefFilter) q.append("fq[]", src.memorix.georefFilter);
    const data = await fetchJsonWithRetry(`${src.memorix.api}/media?${q}`);
    const media: any[] = data?.media || [];
    if (media.length === 0) break;
    for (const m of media) {
      seen++;
      const g = toGeoMap(m, src);
      if (g) out.push(g);
      if (out.length >= limit) break;
    }
    onProgress?.(seen, out.length, page);
    page++;
    await sleep(110);
  }
  return out;
}
