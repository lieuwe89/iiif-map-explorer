// Extract georeferencing from a Beeldbank GeoJP2 by reading only the front box.
// Validated against GDAL ground truth (see ADR-0003). No GDAL dependency.

const GEOJP2_UUID = Buffer.from("b14bf8bd083d4b43a5ae8cd7d5a6ce03", "hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Bounds {
  ulX: number;
  ulY: number;
  lrX: number;
  lrY: number;
}

/** Locate the GeoJP2 UUID box and return its embedded mini-GeoTIFF bytes. */
export function extractGeoTiff(buf: Buffer): Buffer {
  let idx = 0;
  for (;;) {
    const u = buf.indexOf("uuid", idx, "ascii");
    if (u < 0) throw new Error("GeoJP2 uuid box not found in head");
    if (u >= 4 && buf.subarray(u + 4, u + 20).equals(GEOJP2_UUID)) {
      const boxStart = u - 4;
      const lbox = buf.readUInt32BE(boxStart);
      return buf.subarray(u + 20, boxStart + lbox);
    }
    idx = u + 4;
  }
}

function parseGeoTiff(tiff: Buffer) {
  const le = tiff[0] === 0x49; // 'II' little-endian, 'MM' big-endian
  const dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const u16 = (o: number) => dv.getUint16(o, le);
  const u32 = (o: number) => dv.getUint32(o, le);
  const f64 = (o: number) => dv.getFloat64(o, le);
  if (u16(2) !== 42) throw new Error("bad TIFF magic");
  const ifd = u32(4);
  const n = u16(ifd);
  const tags: Record<number, { count: number; valOff: number }> = {};
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    tags[u16(e)] = { count: u32(e + 4), valOff: e + 8 };
  }
  const doubles = (tag: number): number[] | null => {
    const t = tags[tag];
    if (!t) return null;
    const base = u32(t.valOff); // count*8 > 4 => the field is an offset
    return Array.from({ length: t.count }, (_, k) => f64(base + k * 8));
  };
  const shorts = (tag: number): number[] | null => {
    const t = tags[tag];
    if (!t) return null;
    const base = t.count * 2 > 4 ? u32(t.valOff) : t.valOff;
    return Array.from({ length: t.count }, (_, k) => u16(base + k * 2));
  };
  checkCrs(shorts(34735));
  const scale = doubles(33550); // ModelPixelScale [sx, sy, sz]
  const tie = doubles(33922); // ModelTiepoint [i, j, k, X, Y, Z]
  if (!scale || !tie) {
    if (tags[34264]) throw new Error("rotated/sheared georeferencing (ModelTransformation) is not supported, only north-up");
    throw new Error("missing ModelPixelScale/ModelTiepoint");
  }
  return { scale, tie };
}

/**
 * The bounds are used as WGS84 lon/lat, so refuse anything else with a clear message instead of
 * letting a projected map (e.g. RD New, EPSG:28992) fail the sanity check without a word.
 * GeoKeyDirectory: header [1, 1, 0, count], then [key, location, count, value] per key.
 */
function checkCrs(dir: number[] | null) {
  if (!dir) return; // no GeoKeys: nothing to check, the bounds check still applies
  const keys = new Map<number, number>();
  for (let k = 4; k + 3 < dir.length; k += 4) if (dir[k + 1] === 0) keys.set(dir[k], dir[k + 3]);
  const model = keys.get(1024); // GTModelType: 1 projected, 2 geographic
  if (model === 1) throw new Error(`projected CRS (EPSG:${keys.get(3072) ?? "?"}) is not supported, only WGS84 lon/lat`);
  const geo = keys.get(2048); // GeographicType
  if (geo !== undefined && geo !== 4326) throw new Error(`geographic CRS EPSG:${geo} is not supported, only WGS84 (EPSG:4326)`);
}

export function boundsFromGeoJp2(buf: Buffer, width: number, height: number): Bounds {
  const { scale, tie } = parseGeoTiff(extractGeoTiff(buf));
  const [sx, sy] = scale;
  const [i, j, , X, Y] = tie;
  const ulX = X - i * sx;
  const ulY = Y + j * sy;
  return { ulX, ulY, lrX: ulX + width * sx, lrY: ulY - height * sy };
}

/** Stream the download URL, read only the first maxBytes, then abort. Retries on 429/5xx/network. */
export async function fetchGeoJp2Head(url: string, maxBytes = 16384, retries = 4): Promise<Buffer> {
  for (let attempt = 0; ; attempt++) {
    try {
      const ctrl = new AbortController();
      const res = await fetch(url, { signal: ctrl.signal });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.length;
      }
      ctrl.abort();
      return Buffer.concat(chunks);
    } catch (e) {
      if (attempt >= retries) throw e;
      await sleep(1000 * 2 ** attempt); // 1s, 2s, 4s, 8s
    }
  }
}
