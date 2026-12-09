import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest } from "./manifest.js";

const feature = {
  type: "Feature" as const,
  geometry: { type: "Polygon" as const, coordinates: [[[6, 53], [7, 53], [7, 54], [6, 54], [6, 53]]] },
  properties: {
    id: "abc",
    recordId: "rec",
    title: "Kaart van Groningen",
    dateStart: 1780,
    dateEnd: 1792,
    sizeKm2: 12.5,
    annotationUrl: "annotations/abc.json",
    sourceUrl: "https://www.beeldbankgroningen.nl/x",
    image: "https://images.memorix.nl/gra/iiif/abc",
  },
};
const annotation = {
  target: {
    source: { id: "https://images.memorix.nl/gra/iiif/abc", type: "ImageService2", width: 400, height: 300 },
    selector: { type: "SvgSelector", value: "<svg/>" },
  },
  body: { type: "FeatureCollection", features: [{ type: "Feature" }] },
};
const provider = { name: "Groninger Archieven", homepage: "https://www.groningerarchieven.nl/", collection: "Beeldbank Groningen", language: "nl" };

test("manifest carries metadata, image and georeference", () => {
  const m = buildManifest(feature, annotation, "https://example.org/", provider);
  assert.equal(m.id, "https://example.org/manifests/abc.json");
  assert.equal(m["@context"].at(-1), "http://iiif.io/api/presentation/3/context.json");
  assert.deepEqual(m.label, { nl: ["Kaart van Groningen"] });
  assert.equal(m.navDate, "1780-01-01T00:00:00Z");
  assert.equal(m.metadata[0].value.none[0], "1780–1792");
  const canvas = m.items[0];
  assert.equal(canvas.width, 400);
  assert.equal(canvas.items[0].items[0].body.service[0]["@id"], "https://images.memorix.nl/gra/iiif/abc");
  const georef = canvas.annotations[0].items[0];
  assert.equal(georef.motivation, "georeferencing");
  assert.equal(georef.target.source.id, canvas.id);
  assert.equal(georef.body, annotation.body);
  assert.equal(m.navPlace.features[0].geometry, feature.geometry);
  assert.equal(m.seeAlso[0].id, "https://example.org/annotations/abc.json");
});

test("undated, untitled map gets no navDate and a placeholder label", () => {
  const f = { ...feature, properties: { ...feature.properties, title: "", dateStart: null, dateEnd: null } };
  const m = buildManifest(f, annotation, "https://example.org", provider);
  assert.equal(m.navDate, undefined);
  assert.deepEqual(m.label, { nl: ["(zonder titel)"] });
  assert.equal(m.metadata.some((x: any) => x.label.en[0] === "Date"), false);
});

test("provider and language come from the Source", () => {
  const m = buildManifest(feature, annotation, "https://example.org", {
    name: "Zeeuws Archief", homepage: "https://www.zeeuwsarchief.nl/", collection: "Beeldbank", language: "en",
  });
  assert.deepEqual(m.label, { en: ["Kaart van Groningen"] });
  assert.equal(m.provider[0].id, "https://www.zeeuwsarchief.nl/");
  assert.deepEqual(m.requiredStatement.value, { en: ["Zeeuws Archief, Beeldbank"] });
  assert.deepEqual(m.homepage[0].language, ["en"]);
});
