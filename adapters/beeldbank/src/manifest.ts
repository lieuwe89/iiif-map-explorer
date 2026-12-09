// Build a IIIF Presentation 3 Manifest for one Map: metadata from the Footprints Index, the
// Georeference Annotation embedded on the Canvas (IIIF Georeference Extension), and the Footprint
// as navPlace. The Canvas paints the georeferenced image — the GCPs are in its pixel space.
import type { FootprintFeature } from "@ime/interchange";

type Json = Record<string, any>;

const none = (v: string) => ({ none: [v] });

export interface Provider {
  name: string;
  homepage: string;
  /** Name of the collection the detail pages belong to ("Beeldbank Groningen"). */
  collection: string;
  /** BCP-47 language of titles and names ("nl"). */
  language: string;
}

export function buildManifest(feature: FootprintFeature, annotation: Json, siteUrl: string, provider: Provider): Json {
  const p = feature.properties;
  const lang = (v: string) => ({ [provider.language]: [v] });
  const base = siteUrl.replace(/\/$/, "");
  const id = `${base}/manifests/${p.id}.json`;
  const canvas = `${id}#canvas`;
  const service = annotation.target.source as { id: string; width: number; height: number };
  const { width, height } = service;
  const imageService = [{ "@id": service.id, "@type": "ImageService2", profile: "http://iiif.io/api/image/2/level2.json" }];
  const title = p.title?.trim() || "(zonder titel)";

  const metadata: Json[] = [];
  if (p.dateStart != null) {
    const date = p.dateEnd != null && p.dateEnd !== p.dateStart ? `${p.dateStart}–${p.dateEnd}` : String(p.dateStart);
    metadata.push({ label: { nl: ["Datering"], en: ["Date"] }, value: none(date) });
  }
  metadata.push(
    { label: { nl: ["Oppervlakte"], en: ["Ground area"] }, value: none(`${p.sizeKm2} km²`) },
    { label: { nl: ["Beeldbanknummer"], en: ["Record id"] }, value: none(p.recordId) },
  );

  return {
    "@context": [
      "http://iiif.io/api/extension/georef/1/context.json",
      "http://iiif.io/api/extension/navplace/context.json",
      "http://iiif.io/api/presentation/3/context.json",
    ],
    id,
    type: "Manifest",
    label: lang(title),
    metadata,
    ...(p.dateStart != null ? { navDate: `${p.dateStart}-01-01T00:00:00Z` } : {}),
    requiredStatement: {
      label: { nl: ["Bron"], en: ["Source"] },
      value: lang(`${provider.name}, ${provider.collection}`),
    },
    provider: [
      {
        id: provider.homepage,
        type: "Agent",
        label: lang(provider.name),
        homepage: [{ id: provider.homepage, type: "Text", label: lang(provider.name), format: "text/html" }],
      },
    ],
    homepage: [
      { id: p.sourceUrl, type: "Text", label: lang(provider.collection), format: "text/html", language: [provider.language] },
    ],
    seeAlso: [
      {
        id: `${base}/${p.annotationUrl}`,
        type: "Annotation",
        label: { en: ["Georeference Annotation (standalone, targets the image service)"] },
        format: "application/json",
        profile: "http://iiif.io/api/extension/georef/1/context.json",
      },
    ],
    thumbnail: [{ id: `${service.id}/full/300,/0/default.jpg`, type: "Image", format: "image/jpeg", service: imageService }],
    navPlace: {
      id: `${id}#place`,
      type: "FeatureCollection",
      features: [{ id: `${id}#footprint`, type: "Feature", properties: { label: lang(title) }, geometry: feature.geometry }],
    },
    items: [
      {
        id: canvas,
        type: "Canvas",
        label: lang(title),
        width,
        height,
        items: [
          {
            id: `${id}#page`,
            type: "AnnotationPage",
            items: [
              {
                id: `${id}#image`,
                type: "Annotation",
                motivation: "painting",
                target: canvas,
                body: {
                  id: `${service.id}/full/max/0/default.jpg`,
                  type: "Image",
                  format: "image/jpeg",
                  width,
                  height,
                  service: imageService,
                },
              },
            ],
          },
        ],
        annotations: [
          {
            id: `${id}#georef-page`,
            type: "AnnotationPage",
            items: [
              {
                id: `${id}#georef`,
                type: "Annotation",
                motivation: "georeferencing",
                target: { type: "SpecificResource", source: { id: canvas, type: "Canvas" }, selector: annotation.target.selector },
                body: annotation.body,
              },
            ],
          },
        ],
      },
    ],
  };
}
