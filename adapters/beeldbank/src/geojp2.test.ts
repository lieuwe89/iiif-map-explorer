import { test } from "node:test";
import assert from "node:assert/strict";
import { boundsFromGeoJp2 } from "./geojp2.js";

const UUID = Buffer.from("b14bf8bd083d4b43a5ae8cd7d5a6ce03", "hex");

/** A little-endian mini-GeoTIFF with the given tags, wrapped in a GeoJP2 uuid box. */
function geoJp2(opts: { geoKeys?: number[]; scale?: number[]; tie?: number[]; transform?: number[] }): Buffer {
  type Tag = { tag: number; type: number; values: number[] };
  const tags: Tag[] = [];
  if (opts.scale) tags.push({ tag: 33550, type: 12, values: opts.scale });
  if (opts.tie) tags.push({ tag: 33922, type: 12, values: opts.tie });
  if (opts.transform) tags.push({ tag: 34264, type: 12, values: opts.transform });
  if (opts.geoKeys) tags.push({ tag: 34735, type: 3, values: opts.geoKeys });
  tags.sort((a, b) => a.tag - b.tag);
  const ifd = 8;
  let data = ifd + 2 + tags.length * 12 + 4;
  const buf = Buffer.alloc(4096);
  buf.write("II", 0, "ascii");
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(ifd, 4);
  buf.writeUInt16LE(tags.length, ifd);
  tags.forEach((t, i) => {
    const e = ifd + 2 + i * 12;
    buf.writeUInt16LE(t.tag, e);
    buf.writeUInt16LE(t.type, e + 2);
    buf.writeUInt32LE(t.values.length, e + 4);
    const size = t.type === 12 ? 8 : 2;
    const inline = t.values.length * size <= 4;
    const at = inline ? e + 8 : data;
    if (!inline) buf.writeUInt32LE(data, e + 8);
    t.values.forEach((v, k) => (size === 8 ? buf.writeDoubleLE(v, at + k * 8) : buf.writeUInt16LE(v, at + k * 2)));
    if (!inline) data += t.values.length * size;
  });
  const tiff = buf.subarray(0, data);
  const box = Buffer.alloc(8 + 16 + tiff.length);
  box.writeUInt32BE(box.length, 0);
  box.write("uuid", 4, "ascii");
  UUID.copy(box, 8);
  tiff.copy(box, 24);
  return Buffer.concat([Buffer.alloc(12), box]);
}

// The GeoKeys the Groningen GeoJP2s carry: geographic, EPSG:4326, degrees.
const WGS84 = [1, 1, 0, 3, 1024, 0, 1, 2, 2048, 0, 1, 4326, 2054, 0, 1, 9102];
const north = { scale: [0.001, 0.001, 0], tie: [0, 0, 0, 6.5, 53.3, 0] };

test("north-up WGS84 GeoJP2 gives bounds", () => {
  const b = boundsFromGeoJp2(geoJp2({ ...north, geoKeys: WGS84 }), 100, 200);
  assert.deepEqual(b, { ulX: 6.5, ulY: 53.3, lrX: 6.6, lrY: 53.3 - 0.2 });
});

test("projected CRS is refused by name", () => {
  const rd = [1, 1, 0, 2, 1024, 0, 1, 1, 3072, 0, 1, 28992];
  assert.throws(() => boundsFromGeoJp2(geoJp2({ ...north, geoKeys: rd }), 100, 200), /projected CRS \(EPSG:28992\)/);
});

test("another geographic datum is refused", () => {
  const ed50 = [1, 1, 0, 2, 1024, 0, 1, 2, 2048, 0, 1, 4230];
  assert.throws(() => boundsFromGeoJp2(geoJp2({ ...north, geoKeys: ed50 }), 100, 200), /EPSG:4230/);
});

test("a rotated ModelTransformation is refused with a clear message", () => {
  const transform = [0.001, 0.0002, 0, 6.5, 0.0002, -0.001, 0, 53.3, 0, 0, 0, 0, 0, 0, 0, 1];
  assert.throws(() => boundsFromGeoJp2(geoJp2({ transform, geoKeys: WGS84 }), 100, 200), /ModelTransformation/);
});
