import { test } from "node:test";
import assert from "node:assert/strict";
import { pickDate, toGeoMap } from "./memorix.js";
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

test("date: first configured field that holds a year wins (creation date over subject date)", () => {
  const fields = ["datum_vervaardiging", "jaar_uitgave", "date"];
  assert.deepEqual(pickDate({ datum_vervaardiging: "1830", date: "1277" }, fields), [1830, 1830]);
  assert.deepEqual(pickDate({ datum_vervaardiging: "z.d.", jaar_uitgave: "1898", date: "1277" }, fields), [1898, 1898]);
  assert.deepEqual(pickDate({ date: "1972" }, fields), [1972, 1972]);
  assert.deepEqual(pickDate({}, fields), [null, null]);
  assert.deepEqual(pickDate({ date: "ca. 1970" }, "date"), [1970, 1970]);
});

test("record without a georeferenced asset is skipped", () => {
  assert.equal(toGeoMap({ id: "r", asset: [{ uuid: "a", isgeotiff: false }] }, src), null);
});
