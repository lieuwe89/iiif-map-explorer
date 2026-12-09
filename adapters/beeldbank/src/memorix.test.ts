import { test } from "node:test";
import assert from "node:assert/strict";
import { toGeoMap } from "./memorix.js";
import type { MemorixSource } from "./config.js";

const src = {
  id: "t",
  memorix: {
    api: "", apiKey: "", iiif: "", download: "", georefFilter: null,
    dateField: "datering",
    detailUrl: "https://example.org/detail/{recordId}?asset={assetId}",
  },
} as unknown as MemorixSource;

test("record -> map: georeferenced asset, original scan, configured date field and detail URL", () => {
  const g = toGeoMap(
    {
      id: "rec1",
      title: "Kaart",
      metadata: [{ field: "datering", value: "1780-1792" }, { field: "date", value: "1900" }],
      asset: [
        { uuid: "scan", isgeotiff: false },
        { uuid: "warp", isgeotiff: true, width: 10, height: 20, mapdata: { center: { lat: 51.5, lng: 3.6 } } },
      ],
    },
    src,
  );
  assert.equal(g?.assetId, "warp");
  assert.equal(g?.originalAssetId, "scan");
  assert.deepEqual([g?.dateStart, g?.dateEnd], [1780, 1792]);
  assert.equal(g?.sourceUrl, "https://example.org/detail/rec1?asset=warp");
});

test("record without a georeferenced asset is skipped", () => {
  assert.equal(toGeoMap({ id: "r", asset: [{ uuid: "a", isgeotiff: false }] }, src), null);
});
