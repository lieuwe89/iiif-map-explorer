import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type React from "react";
import type { FeatureCollection } from "geojson";
import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { WarpedMapLayer } from "@allmaps/maplibre";
import type { FootprintFeature, FootprintsIndex, FootprintProperties } from "@ime/interchange";
import { applyFilters, featureCenter, rankFeatures, type BBox, type Filters } from "./core/viewportFit";
import { isNarrow, nearestSheet, type SheetState } from "./core/sheet";

const OSM_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: "raster",
      tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
      tileSize: 256,
      attribution: "© OpenStreetMap contributors",
    },
  },
  // Quiet basemap: same OSM tiles, drained of colour and faded towards white, so the teal
  // outlines and the draped maps carry the picture.
  layers: [
    { id: "paper", type: "background", paint: { "background-color": "#fff" } },
    {
      id: "osm",
      type: "raster",
      source: "osm",
      paint: { "raster-saturation": -0.9, "raster-contrast": -0.1, "raster-opacity": 0.65 },
    },
  ],
};

const SOURCE = __SOURCE__;
const [YEAR_MIN, YEAR_MAX] = SOURCE.years;
const DEFAULT_FILTERS: Filters = { yearMin: YEAR_MIN, yearMax: YEAR_MAX, sizeMin: 0.01, sizeMax: 100000, hideUndated: false };
const PAGE_SIZE = 25;
const EMPTY = { type: "FeatureCollection", features: [] } as const;

const BIN = 25; // years per histogram bar
// Century shortcuts: every century that starts inside the range (after its first year).
const CENTURIES = Array.from(
  { length: Math.max(0, Math.floor(YEAR_MAX / 100) - Math.floor(YEAR_MIN / 100)) },
  (_, i) => (Math.floor(YEAR_MIN / 100) + 1 + i) * 100,
);
const ordinal = (n: number) =>
  n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th");
const ACCENT = "#00a396"; // teal: outlines, dots and UI accent (keep in step with --accent in index.css)
const INK = "#1a1a1a";

const fmtSize = (v: number) => (v >= 100 ? Math.round(v).toLocaleString() : v.toFixed(v < 1 ? 2 : 1));
// IIIF thumbnails — width-constrained so aspect is always preserved (no squish). PNG keeps the
// georeferenced image's transparent corners; the original scan has none, so JPEG.
const thumbOf = (p: FootprintProperties) =>
  p.originalImage ? `${p.originalImage}/full/400,/0/default.jpg` : `${p.image}/full/300,/0/default.png`;
// List thumbnail: the georeferenced image itself (one small request per row).
const listThumbOf = (p: FootprintProperties) => `${p.image}/full/96,/0/default.png`;
const fmtYear = (p: FootprintProperties) => (p.dateStart == null ? "undated" : String(p.dateStart));

const boundsOf = (f: FootprintFeature): [[number, number], [number, number]] => {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  const walk = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === "number") {
      const [x, y] = c as number[];
      if (x < w) w = x;
      if (x > e) e = x;
      if (y < s) s = y;
      if (y > n) n = y;
    } else c.forEach(walk);
  };
  walk((f.geometry as { coordinates: unknown }).coordinates);
  return [[w, s], [e, n]];
};

const bboxOf = (m: maplibregl.Map): BBox => {
  const b = m.getBounds();
  return { w: b.getWest(), s: b.getSouth(), e: b.getEast(), n: b.getNorth() };
};

// Copy to clipboard, falling back to a hidden textarea where the async API is blocked
// (some iframes / non-secure contexts).
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

// Two-thumb range slider on one shared track — the handles bump and can't cross
// (so the selection can never invert to "empty"). Works in the caller's numeric domain;
// the size filter passes log10 bounds and converts on change.
function DualRange({
  min,
  max,
  step,
  low,
  high,
  onChange,
}: {
  min: number;
  max: number;
  step: number;
  low: number;
  high: number;
  onChange: (low: number, high: number) => void;
}) {
  const [active, setActive] = useState<"low" | "high" | null>(null);
  const pct = (v: number) => ((v - min) / (max - min)) * 100;
  return (
    <div className="dual">
      <div className="dual-track" />
      <div className="dual-fill" style={{ left: `${pct(low)}%`, right: `${100 - pct(high)}%` }} />
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={low}
        style={{ zIndex: active === "low" ? 5 : 3 }}
        onPointerDown={() => setActive("low")}
        onChange={(e) => onChange(Math.min(+e.target.value, high), high)}
      />
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={high}
        style={{ zIndex: active === "high" ? 5 : 4 }}
        onPointerDown={() => setActive("high")}
        onChange={(e) => onChange(low, Math.max(+e.target.value, low))}
      />
    </div>
  );
}

// Single-thumb slider styled like DualRange (square thumb, accent fill).
function Range({ value, onChange, label }: { value: number; onChange: (v: number) => void; label: string }) {
  return (
    <input
      type="range"
      className="range"
      aria-label={label}
      min={0}
      max={1}
      step={0.05}
      value={value}
      style={{ "--p": `${value * 100}%` } as React.CSSProperties}
      onChange={(e) => onChange(+e.target.value)}
    />
  );
}

function MapRow({
  p,
  on,
  onPick,
  onHover,
}: {
  p: FootprintProperties;
  on: boolean;
  onPick: () => void;
  onHover: (id: string | null) => void;
}) {
  return (
    <li className={on ? "on" : ""}>
      <button
        type="button"
        onClick={onPick}
        onMouseEnter={() => onHover(p.id)}
        onMouseLeave={() => onHover(null)}
        onFocus={() => onHover(p.id)}
        onBlur={() => onHover(null)}
      >
        <img src={listThumbOf(p)} alt="" loading="lazy" />
        <span className="txt">
          <span className="tt">{p.title || "(untitled)"}</span>
          <span className="mm">
            {fmtYear(p)} · {fmtSize(p.sizeKm2)} km²
          </span>
        </span>
      </button>
    </li>
  );
}

// Location search via Photon (komoot — free, no key, OSM data). Type-ahead, biased to the
// Source's centre; picking a result flies/fits the basemap there and drops a pin. The viewport-fit
// ranking then surfaces the Maps in view — search only moves the camera.
function GeoSearch({ map }: { map: { current: maplibregl.Map | null } }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Array<Record<string, any>>>([]);
  const [open, setOpen] = useState(false);
  const markerRef = useRef<maplibregl.Marker | null>(null);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    const query = q.trim();
    if (query.length < 2) {
      setResults([]);
      setOpen(false);
      return;
    }
    const ctrl = new AbortController();
    timer.current = window.setTimeout(() => {
      fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=5&lang=en&lat=${SOURCE.center[1]}&lon=${SOURCE.center[0]}`, {
        signal: ctrl.signal,
      })
        .then((r) => r.json())
        .then((d) => {
          setResults(d.features ?? []);
          setOpen(true);
        })
        .catch(() => {});
    }, 250);
    return () => {
      if (timer.current) clearTimeout(timer.current);
      ctrl.abort();
    };
  }, [q]);

  const mainLabel = (f: Record<string, any>) => {
    const p = f.properties ?? {};
    return [p.name, p.city, p.county, p.state, p.country]
      .filter((x: string, i: number, a: string[]) => x && a.indexOf(x) === i)
      .join(", ");
  };
  // Dropdown label adds the OSM type so same-named places are distinguishable.
  const label = (f: Record<string, any>) => {
    const k = f.properties?.osm_value;
    return mainLabel(f) + (k && k !== "yes" ? ` · ${k}` : "");
  };

  const pick = (f: Record<string, any>) => {
    const m = map.current;
    if (!m) return;
    const [lon, lat] = f.geometry.coordinates as [number, number];
    const ext = f.properties?.extent as number[] | undefined; // [west, north, east, south]
    if (ext && ext.length === 4) {
      m.fitBounds(
        [
          [ext[0], ext[3]],
          [ext[2], ext[1]],
        ],
        { padding: 64, maxZoom: 15, duration: 800 },
      );
    } else {
      m.flyTo({ center: [lon, lat], zoom: 13, duration: 800 });
    }
    markerRef.current?.remove();
    markerRef.current = new maplibregl.Marker({ color: INK }).setLngLat([lon, lat]).addTo(m);
    setQ(mainLabel(f));
    setOpen(false);
  };
  const clear = () => {
    setQ("");
    setResults([]);
    setOpen(false);
    markerRef.current?.remove();
    markerRef.current = null;
  };

  return (
    <div className="geosearch">
      <div className="geo-input-wrap">
        <input
          type="text"
          placeholder="Search a place…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onFocus={() => results.length > 0 && setOpen(true)}
          onBlur={() => window.setTimeout(() => setOpen(false), 150)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && results[0]) pick(results[0]);
            else if (e.key === "Escape") setOpen(false);
          }}
        />
        {q.length > 0 && (
          <button
            type="button"
            className="geo-clear"
            aria-label="Clear search"
            onMouseDown={(e) => {
              e.preventDefault();
              clear();
            }}
          >
            ×
          </button>
        )}
      </div>
      {open && results.length > 0 && (
        <ul className="geo-results">
          {results.map((f, i) => (
            <li key={i} onMouseDown={() => pick(f)}>
              {label(f)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// Grip on top of the bottom sheet (narrow screens only; hidden by CSS otherwise). Dragging snaps
// to the nearest height; a tap toggles half ↔ low (from full: back to half). While dragging only
// the panel gets an inline height, so the map resizes once, on release.
function Grip({ panel, state, set }: { panel: { current: HTMLDivElement | null }; state: SheetState; set: (s: SheetState) => void }) {
  const start = useRef<{ y: number; h: number } | null>(null);
  const dragged = useRef(false);
  const release = () => {
    const el = panel.current;
    if (!start.current || !el) return;
    const h = el.offsetHeight;
    start.current = null;
    el.classList.remove("dragging");
    el.style.height = "";
    if (dragged.current) set(nearestSheet(h, window.innerHeight));
  };
  return (
    <button
      type="button"
      className="grip"
      aria-label={state === "low" ? "Show more of the panel" : "Show less of the panel"}
      onPointerDown={(e) => {
        if (!panel.current) return;
        start.current = { y: e.clientY, h: panel.current.offsetHeight };
        dragged.current = false;
        e.currentTarget.setPointerCapture?.(e.pointerId);
      }}
      onPointerMove={(e) => {
        const el = panel.current;
        if (!start.current || !el) return;
        if (Math.abs(e.clientY - start.current.y) > 6) dragged.current = true;
        if (dragged.current) {
          el.classList.add("dragging");
          el.style.height = `${start.current.h + start.current.y - e.clientY}px`;
        }
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onClick={() => {
        // The click that follows a drag doesn't count.
        if (dragged.current) dragged.current = false;
        else set(state === "half" ? "low" : "half");
      }}
    >
      {/* Points where a tap takes the sheet: up from low, down from half and full. */}
      <svg width="28" height="12" viewBox="0 0 28 12" aria-hidden="true">
        <path d="M3 9 L14 3 L25 9" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="square" />
      </svg>
    </button>
  );
}

export default function App() {
  const mapRef = useRef<maplibregl.Map | null>(null);
  const warpedRef = useRef<WarpedMapLayer | null>(null);
  const allRef = useRef<FootprintFeature[]>([]);
  const propsById = useRef<Map<string, FootprintProperties>>(new Map());
  const rankedRef = useRef<FootprintFeature[]>([]); // filtered + viewport-ranked, current view
  const drapedUrl = useRef<string | null>(null);
  const filtersRef = useRef<Filters>(DEFAULT_FILTERS);
  const pageRef = useRef(0);
  const selectedRef = useRef<FootprintProperties | null>(null);
  const toastTimer = useRef<number | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const [ready, setReady] = useState(false);
  const [total, setTotal] = useState(0);
  const [inView, setInView] = useState(0);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<FootprintProperties | null>(null);
  const [candidates, setCandidates] = useState<FootprintProperties[]>([]);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [thumb, setThumb] = useState<string | null>(null);
  const [manifestUrl, setManifestUrl] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [opacity, setOpacity] = useState(0.85);
  const [hideOutlines, setHideOutlines] = useState(false);
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [pageItems, setPageItems] = useState<FootprintProperties[]>([]);
  const [hist, setHist] = useState<number[]>([]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [moreTitle, setMoreTitle] = useState(false);
  const [draping, setDraping] = useState(false); // selected, but no imagery on the map yet
  // Narrow screens: the panel is a bottom sheet. Quiet opening: map first, sheet low.
  const [sheet, setSheet] = useState<SheetState>("low");
  useEffect(() => {
    document.body.dataset.sheet = sheet;
  }, [sheet]);
  const sheetUp = useCallback(() => setSheet((s) => (s === "low" ? "half" : s)), []);

  // Render the current page slice (+ the pinned selection) into the GeoJSON source.
  const renderPage = useCallback(() => {
    const map = mapRef.current;
    if (!map || !map.getSource("fp")) return;
    const start = pageRef.current * PAGE_SIZE;
    const slice = rankedRef.current.slice(start, start + PAGE_SIZE);
    setPageItems(slice.map((f) => f.properties));
    const sel = selectedRef.current;
    if (sel && !slice.some((f) => f.properties.id === sel.id)) {
      const selFeat = allRef.current.find((f) => f.properties.id === sel.id);
      if (selFeat) slice.push(selFeat);
    }
    (map.getSource("fp") as maplibregl.GeoJSONSource).setData({
      type: "FeatureCollection",
      features: slice,
    } as unknown as FeatureCollection);
    if (map.getLayer("fp-selected"))
      map.setFilter("fp-selected", ["==", ["get", "id"], sel ? sel.id : "\u0000"]);
  }, []);

  // Re-rank for the current viewport + filters; reset to the first page.
  const recompute = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    const sticky = selectedRef.current ? new Set([selectedRef.current.id]) : new Set<string>();
    const filtered = applyFilters(allRef.current, filtersRef.current);
    rankedRef.current = rankFeatures(filtered, bboxOf(map), sticky);
    pageRef.current = 0;
    setInView(rankedRef.current.length);
    setPage(0);
    renderPage();
  }, [renderPage]);

  useEffect(() => {
    const map = new maplibregl.Map({ container: "map", style: OSM_STYLE, center: SOURCE.center, zoom: SOURCE.zoom });
    mapRef.current = map;

    map.on("load", async () => {
      const raw: FootprintsIndex = await fetch(`/footprints.geojson?v=${__BUILD__}`).then((r) => r.json());
      allRef.current = raw.features;
      for (const ft of raw.features) propsById.current.set(ft.properties.id, ft.properties);
      setTotal(raw.features.length);
      const bins = new Array(Math.ceil((YEAR_MAX - YEAR_MIN) / BIN)).fill(0);
      for (const ft of raw.features) {
        const y = ft.properties.dateStart;
        if (y != null && y >= YEAR_MIN && y <= YEAR_MAX) bins[Math.min(bins.length - 1, Math.floor((y - YEAR_MIN) / BIN))]++;
      }
      setHist(bins);

      map.addSource("fp", { type: "geojson", data: EMPTY as unknown as FeatureCollection, generateId: true });
      map.addSource("centroids", { type: "geojson", data: EMPTY as unknown as FeatureCollection });

      // Locator dots for every filtered Map (all zooms) — so you can see where Maps are, especially
      // the small ones, and know where to zoom in even when no outline qualifies for the current view.
      map.addLayer({
        id: "fp-dots",
        type: "circle",
        source: "centroids",
        paint: {
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 6, 1, 11, 3],
          "circle-color": ACCENT,
          "circle-opacity": ["interpolate", ["linear"], ["zoom"], 7, 0.12, 10, 0.25, 12, 0.45],
        },
      });

      // Invisible fill = a full-footprint click/hover target (interaction ignores paint opacity);
      // tinted only on hover so outlines never compound into "colour soup".
      map.addLayer({
        id: "fp-fill",
        type: "fill",
        source: "fp",
        paint: {
          "fill-color": ACCENT,
          "fill-opacity": ["case", ["boolean", ["feature-state", "hover"], false], 0.12, 0],
        },
      });

      const warped = new WarpedMapLayer();
      map.addLayer(warped as unknown as maplibregl.LayerSpecification);
      warpedRef.current = warped;
      // Allmaps reports through the map: the first tile of a draped map means there's something to see.
      const drapeShown = () => setDraping(false);
      (map as unknown as { on: (t: string, f: () => void) => void }).on("firstmaptileloaded", drapeShown);
      (map as unknown as { on: (t: string, f: () => void) => void }).on("allrequestedtilesloaded", drapeShown);

      // Browse outlines, above the drape so they stay visible while a map is shown.
      map.addLayer({
        id: "fp-line",
        type: "line",
        source: "fp",
        paint: {
          "line-color": ACCENT,
          "line-width": ["case", ["boolean", ["feature-state", "hover"], false], 2.2, 1.4],
          "line-opacity": 0.85,
        },
      });

      // The single selected Map, highlighted on top.
      map.addLayer({
        id: "fp-selected",
        type: "line",
        source: "fp",
        filter: ["==", ["get", "id"], "\u0000"],
        paint: { "line-color": ACCENT, "line-width": 3, "line-opacity": 1 },
      });

      // Highlight (ink) for the list row the cursor is over — shows which stacked Map is which.
      map.addLayer({
        id: "fp-hover",
        type: "line",
        source: "fp",
        filter: ["==", ["get", "id"], " "],
        paint: { "line-color": INK, "line-width": 3, "line-opacity": 1 },
      });

      // Hover and click agree: of all Maps under the cursor, the smallest (most specific) one is
      // outlined on hover, and that same one drapes on click.
      let hoveredId: number | undefined;
      let hoveredMap: string | undefined;
      const clearHover = () => {
        if (hoveredId !== undefined) {
          map.setFeatureState({ source: "fp", id: hoveredId }, { hover: false });
          hoveredId = undefined;
          hoveredMap = undefined;
        }
      };
      map.on("mousemove", "fp-fill", (e) => {
        if (!e.features?.length) return;
        const top = e.features.reduce((a, b) => ((b.properties!.sizeKm2 as number) < (a.properties!.sizeKm2 as number) ? b : a));
        if (top.id === hoveredId) return;
        clearHover();
        hoveredId = top.id as number;
        hoveredMap = top.properties!.id as string;
        map.setFeatureState({ source: "fp", id: hoveredId }, { hover: true });
        map.getCanvas().style.cursor = "pointer";
      });
      map.on("mouseleave", "fp-fill", () => {
        clearHover();
        map.getCanvas().style.cursor = "";
      });

      map.on("click", ["fp-fill", "fp-line"], (e) => {
        const feats = e.features ?? [];
        if (!feats.length) return;
        // Every Map under the cursor (deduped), smallest first — a chooser for overlapping stacks.
        // The smallest auto-drapes (the most specific); the list lets you reach the others.
        const seen = new Set<string>();
        const cands: FootprintProperties[] = [];
        for (const f of feats) {
          const id = f.properties!.id as string;
          if (seen.has(id)) continue;
          seen.add(id);
          const p = propsById.current.get(id);
          if (p) cands.push(p);
        }
        cands.sort((a, b) => a.sizeKm2 - b.sizeKm2);
        setCandidates(cands);
        setSelected(cands.find((c) => c.id === hoveredMap) ?? cands[0] ?? null);
        sheetUp();
      });

      // Shared link: ?map=<id> drapes that map and frames it.
      const want = new URLSearchParams(location.search).get("map");
      const wanted = want ? raw.features.find((f) => f.properties.id === want) : undefined;
      if (wanted) {
        setSelected(wanted.properties);
        // Narrow: the half sheet sits under the map, so no side padding for the panel.
        const padding = isNarrow() ? 24 : { top: 60, bottom: 60, left: 360, right: 60 };
        map.fitBounds(boundsOf(wanted), { padding, duration: 0 });
        sheetUp();
      }

      setReady(true);
      recompute();
      map.on("moveend", recompute);
    });

    return () => map.remove();
  }, [recompute, sheetUp]);

  // Drape ONLY the selected Map (replace any previous), pin it into the rendered set + highlight.
  useEffect(() => {
    selectedRef.current = selected;
    const map = mapRef.current;
    const w = warpedRef.current;
    if (!map || !w) return;
    if (drapedUrl.current) {
      w.removeGeoreferenceAnnotationByUrl(drapedUrl.current).catch(() => {});
      drapedUrl.current = null;
    }
    setDraping(!!selected);
    let giveUp: number | undefined;
    if (selected) {
      drapedUrl.current = "/" + selected.annotationUrl;
      w.addGeoreferenceAnnotationByUrl(drapedUrl.current).catch(() => setDraping(false));
      // Never leave the notice up forever if the image server stays silent.
      giveUp = window.setTimeout(() => setDraping(false), 30000);
    }
    if (ready) renderPage();
    return () => clearTimeout(giveUp);
  }, [selected, ready, renderPage]);

  // Keep ?map= in step with the draped map, so the address bar is always the shareable link.
  useEffect(() => {
    if (!ready) return;
    const url = new URL(location.href);
    if (selected) url.searchParams.set("map", selected.id);
    else url.searchParams.delete("map");
    history.replaceState(null, "", url);
    setMoreTitle(false);
  }, [selected, ready]);

  useEffect(() => {
    filtersRef.current = filters;
    if (ready) recompute();
  }, [filters, ready, recompute]);

  // Locator dots = centroids of ALL filtered Maps (debounced; independent of the viewport).
  useEffect(() => {
    if (!ready) return;
    const map = mapRef.current;
    if (!map || !map.getSource("centroids")) return;
    const id = setTimeout(() => {
      const pts = applyFilters(allRef.current, filters).map((f) => {
        const [x, y] = featureCenter(f);
        return { type: "Feature", geometry: { type: "Point", coordinates: [x, y] }, properties: {} };
      });
      (map.getSource("centroids") as maplibregl.GeoJSONSource).setData({
        type: "FeatureCollection",
        features: pts,
      } as unknown as FeatureCollection);
    }, 150);
    return () => clearTimeout(id);
  }, [filters, ready]);

  // Sidebar thumbnail = the ORIGINAL (non-georeferenced) scan when the Source has one — the image
  // we drape is warped (tilted in a nodata canvas), which looks squished as a thumbnail.
  useEffect(() => {
    setThumb(selected ? thumbOf(selected) : null);
    // Our own IIIF Presentation manifest for this Map: metadata + embedded georeference.
    setManifestUrl(selected ? `${location.origin}/manifests/${selected.id}.json` : null);
  }, [selected]);

  useEffect(() => {
    const map = mapRef.current;
    if (map?.getLayer("fp-hover")) map.setFilter("fp-hover", ["==", ["get", "id"], hoverId ?? " "]);
  }, [hoverId]);
  useEffect(() => {
    warpedRef.current?.setOpacity(opacity);
  }, [opacity]);

  // Hide all outline chrome (browse outlines, the draped map's highlight, locator dots) while a Map
  // is draped, so the warped imagery reads clean. fp-fill (invisible) stays, so you can still
  // click to drape another Map. Only takes effect when something is draped — otherwise the empty
  // basemap would have nothing on it.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const hidden = hideOutlines && !!selected;
    for (const id of ["fp-selected", "fp-dots"]) {
      if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", hidden ? "none" : "visible");
    }
    // Browse outlines: full strength while picking; pushed back once a map is draped so the chosen
    // frame stands out; when hidden, only the outline under the cursor shows.
    const rest = hidden ? 0 : selected ? 0.3 : 0.85;
    if (map.getLayer("fp-line"))
      map.setPaintProperty("fp-line", "line-opacity", ["case", ["boolean", ["feature-state", "hover"], false], 1, rest]);
  }, [hideOutlines, selected, ready]);

  const pageCount = Math.max(1, Math.ceil(inView / PAGE_SIZE));
  const from = inView === 0 ? 0 : page * PAGE_SIZE + 1;
  const to = Math.min(inView, (page + 1) * PAGE_SIZE);
  const go = (d: number) => {
    const p = Math.min(pageCount - 1, Math.max(0, page + d));
    pageRef.current = p;
    setPage(p);
    renderPage();
  };
  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2200);
  };
  const copyLink = () =>
    copyText(location.href).then((ok) => showToast(ok ? "Link copied to clipboard" : "Couldn’t copy to clipboard"));
  const histMax = useMemo(() => Math.max(1, ...hist), [hist]);
  const allYears = filters.yearMin === YEAR_MIN && filters.yearMax === YEAR_MAX;
  const allSizes = filters.sizeMin <= 0.01 && filters.sizeMax >= 1e5;
  const centuryEnd = (c: number) => Math.min(c + 99, YEAR_MAX);
  const pick = (p: FootprintProperties) => {
    setCandidates([]);
    setSelected(p);
  };
  const remove = () => {
    setCandidates([]);
    setSelected(null);
  };
  const showFilters = !selected || filtersOpen;

  const display = (
    <>
      <div className="row">
        <div className="lbl">
          <span>Opacity</span>
          <span className="val">{Math.round(opacity * 100)}%</span>
        </div>
        <Range value={opacity} onChange={setOpacity} label="Opacity of the draped map" />
      </div>
      {/* Only acts while a map is draped: without one you need the outlines to pick. */}
      <button
        type="button"
        className="btn toggle"
        aria-pressed={hideOutlines}
        disabled={!selected}
        onClick={() => setHideOutlines((v) => !v)}
      >
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <rect x="1" y="1" width="14" height="10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray={hideOutlines ? "none" : "2 2"} />
        </svg>
        {hideOutlines ? "Show outlines" : "Hide outlines"}
      </button>
    </>
  );

  const copyManifest = () => {
    if (!manifestUrl) return;
    copyText(manifestUrl).then((ok) =>
      showToast(ok ? "IIIF manifest link copied to clipboard" : "Couldn’t copy to clipboard"),
    );
  };

  return (
    <>
      <div id="map" />
      <GeoSearch map={mapRef} />
      <div ref={panelRef} className={collapsed ? "panel collapsed" : "panel"}>
        <Grip panel={panelRef} state={sheet} set={setSheet} />
        <div className="hdr">
          <h1>
            <img className="logo" src="/logo-inline.svg" alt="IIIF Map Explorer" />
          </h1>
          <button
            type="button"
            className="btn icon"
            aria-label={collapsed ? "Expand panel" : "Collapse panel"}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed ? "+" : "–"}
          </button>
        </div>
        {!collapsed && (
          <>
            {showFilters ? (
              <div className="sub">
                <span>{SOURCE.name} · {total.toLocaleString()} georeferenced maps</span>
                {selected && (
                  <button type="button" className="link" onClick={() => setFiltersOpen(false)}>
                    Hide filters
                  </button>
                )}
              </div>
            ) : (
              <div className="sub">
                <span>
                {allYears ? "All years" : `Year ${filters.yearMin}–${filters.yearMax}`} ·{" "}
                {allSizes ? "all sizes" : `${fmtSize(filters.sizeMin)}–${fmtSize(filters.sizeMax)} km²`}
                {filters.hideUndated && " · dated only"}
                </span>
                <button type="button" className="link" onClick={() => setFiltersOpen(true)}>
                  Filters
                </button>
              </div>
            )}

            {showFilters && (
              <>
                <div className="row">
                  <div className="lbl">
                    <span>Year</span>
                    <span className="val">
                      {filters.yearMin} – {filters.yearMax}
                    </span>
                  </div>
                  <div className="hist" aria-hidden="true">
                    {hist.map((n, i) => {
                      const y = YEAR_MIN + i * BIN;
                      const inRange = y + BIN > filters.yearMin && y <= filters.yearMax;
                      return (
                        <i
                          key={i}
                          className={inRange ? "in" : ""}
                          style={{ height: `${n ? Math.max(4, Math.sqrt(n / histMax) * 100) : 0}%` }}
                        />
                      );
                    })}
                  </div>
                  <DualRange
                    min={YEAR_MIN}
                    max={YEAR_MAX}
                    step={1}
                    low={filters.yearMin}
                    high={filters.yearMax}
                    onChange={(lo, hi) => setFilters((f) => ({ ...f, yearMin: lo, yearMax: hi }))}
                  />
                  <div className="chips">
                    {CENTURIES.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className="chip"
                        aria-pressed={!allYears && filters.yearMin <= c && filters.yearMax >= centuryEnd(c)}
                        onClick={() => setFilters((f) => ({ ...f, yearMin: c, yearMax: centuryEnd(c) }))}
                      >
                        {ordinal(c / 100 + 1)}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="chip"
                      aria-pressed={allYears}
                      onClick={() => setFilters((f) => ({ ...f, yearMin: YEAR_MIN, yearMax: YEAR_MAX }))}
                    >
                      All
                    </button>
                  </div>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={filters.hideUndated}
                      onChange={(e) => setFilters((f) => ({ ...f, hideUndated: e.target.checked }))}
                    />
                    Hide maps without a date
                  </label>
                </div>

                <div className="row">
                  <div className="lbl">
                    <span>Map size</span>
                    <span className="val">
                      {fmtSize(filters.sizeMin)} – {fmtSize(filters.sizeMax)} km²
                    </span>
                  </div>
                  <DualRange
                    min={-2}
                    max={5}
                    step={0.1}
                    low={Math.log10(Math.max(filters.sizeMin, 0.01))}
                    high={Math.log10(Math.min(filters.sizeMax, 1e5))}
                    onChange={(lo, hi) => setFilters((f) => ({ ...f, sizeMin: 10 ** lo, sizeMax: 10 ** hi }))}
                  />
                </div>
              </>
            )}

            {selected ? (
              <div className="sel">
                <div className="sel-hdr">
                  <span>{draping ? "Loading…" : "On the map"}</span>
                  <button type="button" className="link" onClick={remove}>
                    ✕ Remove
                  </button>
                </div>
                {thumb ? <img src={thumb} alt="" /> : <div className="thumbph" />}
                <div className={moreTitle ? "t" : "t clamp"}>{selected.title || "(untitled)"}</div>
                <div className="mm">
                  {selected.dateStart ?? "?"}
                  {selected.dateEnd != null && selected.dateEnd !== selected.dateStart ? `–${selected.dateEnd}` : ""} ·{" "}
                  {fmtSize(selected.sizeKm2)} km²
                  {(selected.title?.length ?? 0) > 110 && (
                    <button type="button" className="link" onClick={() => setMoreTitle((v) => !v)}>
                      {moreTitle ? "Less" : "More"}
                    </button>
                  )}
                </div>
                {display}
                <div className="actions">
                  <button type="button" className="link" onClick={copyLink}>
                    Copy link to this map
                  </button>
                  <button type="button" className="link" onClick={copyManifest} disabled={!manifestUrl}>
                    Copy IIIF manifest link
                  </button>
                  <a className="link" href={selected.sourceUrl} target="_blank" rel="noreferrer">
                    {SOURCE.sourceLinkLabel} ↗
                  </a>
                </div>
              </div>
            ) : (
              display
            )}

            {candidates.length > 1 && (
              <div className="row">
                <div className="lbl">
                  <span>{candidates.length} maps here</span>
                  <span className="val">pick another</span>
                </div>
                <ul className="maplist stack">
                  {candidates.map((c) => (
                    <MapRow key={c.id} p={c} on={selected?.id === c.id} onPick={() => setSelected(c)} onHover={setHoverId} />
                  ))}
                </ul>
              </div>
            )}

            <div className="row">
              <div className="lbl">
                <span>Maps in view</span>
                <span className="val">
                  {from}–{to} of {inView.toLocaleString()}
                </span>
              </div>
              {!selected && <div className="hint">Click an outline or a row to drape that map.</div>}
              <ul className="maplist">
                {pageItems.map((p) => (
                  <MapRow key={p.id} p={p} on={selected?.id === p.id} onPick={() => pick(p)} onHover={setHoverId} />
                ))}
              </ul>
              <div className="pager">
                <button type="button" className="btn" onClick={() => go(-1)} disabled={page <= 0}>
                  ‹ Prev
                </button>
                <span className="mm">
                  {page + 1} / {pageCount}
                </span>
                <button type="button" className="btn" onClick={() => go(1)} disabled={page >= pageCount - 1}>
                  Next ›
                </button>
              </div>
            </div>
          </>
        )}
      </div>
      {draping && (
        <div className="loading" role="status">
          <span className="spin" aria-hidden="true" />
          Loading map…
        </div>
      )}
      {toast && <div className="toast">{toast}</div>}
    </>
  );
}
