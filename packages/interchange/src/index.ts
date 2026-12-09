// The contract between a Source Adapter (producer) and the Explorer (consumer).
// See ../../../CONTEXT-MAP.md — "Shared interchange".

/** Minimal per-Map metadata carried in the bulk Footprints Index. */
export interface FootprintProperties {
  /** Stable id for the Map, unique within the Source. */
  id: string;
  /** Source Record id (for linking/debug). */
  recordId: string;
  title: string;
  /** Normalised date range; null when unknown. */
  dateStart: number | null;
  dateEnd: number | null;
  /** Map Size — Footprint ground area in km². */
  sizeKm2: number;
  /** URL of this Map's Georeference Annotation (for lazy draping). */
  annotationUrl: string;
  /** Link back to the Source's detail page. */
  sourceUrl: string;
  /** IIIF Image service id of the georeferenced image (the one that is Draped). */
  image: string;
  /** IIIF Image service id of the original, unwarped scan, when the Source has one. */
  originalImage?: string;
}

export interface FootprintFeature {
  type: "Feature";
  geometry: { type: "Polygon"; coordinates: number[][][] };
  properties: FootprintProperties;
}

/** The bulk artifact: every Map's Footprint + minimal metadata. */
export interface FootprintsIndex {
  type: "FeatureCollection";
  features: FootprintFeature[];
}

/**
 * Source Config — what the Explorer needs to present one Source, written by the Adapter as
 * `source.json` next to the Footprints Index. Read by the Explorer at build time.
 */
export interface SourceConfig {
  /** Short place/collection name shown in the panel ("Groningen"). */
  name: string;
  /** Initial camera; also biases the location search. [lng, lat]. */
  center: [number, number];
  zoom: number;
  /** Range of the date filter and histogram. */
  years: [number, number];
  /** Label of the link to the Map's page at the Source ("View on Beeldbank"). */
  sourceLinkLabel: string;
  /** Page metadata for index.html (title, social card, extra head tags). */
  site: {
    url: string;
    title: string;
    description: string;
    author?: string;
    locale?: string;
    imageAlt?: string;
    /** Raw HTML appended to <head> (e.g. an analytics tag). */
    headHtml?: string;
  };
}
