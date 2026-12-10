# IIIF Map Explorer

A generic, **zero-backend** web app for browsing large collections of georeferenced historical maps published as IIIF — drape the maps onto a modern slippy map, filter them, and explore.

**▶ Live: [mapexplorer.lieuwejongsma.nl](https://mapexplorer.lieuwejongsma.nl)** — the first deployment, the **Groninger Archieven Beeldbank** (16,010 georeferenced maps). The Explorer itself is source-agnostic: adding another collection means writing a small *Source Adapter*, not touching the frontend.

> **Status:** Live. The full Beeldbank collection is harvested (16,010 maps of the 16,106 enumerated — the rest are out-of-region or have degenerate georeferencing and are rejected at source) and the Explorer is deployed as a static site. Bounds match GDAL, ~16 KB is read per map (not the full ~10 MB image), and every Georeference Annotation round-trips through Allmaps' own parser.

## What it does

- Shows map **outlines** (Footprints) at their true, rotated angle — recovered from each scan's transparent (nodata) border, not axis-aligned boxes.
- Keeps the view legible: only the outlines that best **fit the current viewport** are drawn (ranked, 25 at a time, with a **prev/next pager**) — so dense areas never become chaos. Faint **locator dots** mark every filtered map so you can see where they are and zoom in.
- **Click an outline → drapes that map** as live, warped IIIF imagery, with an **opacity slider** and a loading notice until the first tiles arrive. Hover and click agree: the smallest map under the cursor is outlined on hover, and that one drapes on click. Click a crowded spot and a **chooser** lists every map stacked there, with thumbnails (hover a row to highlight its outline, click to drape).
- While a map is draped the other outlines step back so the chosen frame stands out; **Hide outlines** clears them altogether, leaving only the outline under the cursor.
- A **Maps in view** list mirrors the outlines on screen: thumbnail, title, year and size per map.
- Filters by **date** and **map size** with dual-handle range sliders (the handles bump rather than cross). The date filter has a **histogram** of the collection and **century shortcuts**, and can hide maps with no known date. Filters fold to one line while a map is draped.
- A card for the draped map: title, date, size, the **original (non-warped) scan** as a thumbnail, a link back to the source, and two copy actions — a **shareable link** (`?map=<id>` reopens the Explorer with that map draped and framed) and the map's **IIIF manifest**.
- Every map has a **IIIF Presentation 3 manifest** at `/manifests/<id>.json`: label and metadata, `navDate`, the georeference embedded as an annotation on the canvas (IIIF Georeference Extension), and the footprint as `navPlace`. Manifests and annotations are served with CORS, so they open in other viewers — checked in Allmaps Viewer.
- A **location search** (Photon / OpenStreetMap, no key) flies the basemap to any place you type — jump to an area and the relevant outlines appear.
- One visual language: a single teal accent on a greyscale basemap, right angles throughout (the map frames are rectangles; so is the UI). The panel collapses to its title bar.

## Architecture

Two bounded contexts, one contract between them — see **[CONTEXT-MAP.md](CONTEXT-MAP.md)**:

- **Explorer** (`explorer/`) — the generic React frontend. Consumes only the interchange.
- **Source Adapter** (`adapters/<source>/`) — turns one collection into the interchange. First: `adapters/beeldbank/`.

The interchange is the **Georeference Annotation** (W3C / Allmaps): each map is one annotation (IIIF resource + GCPs + clipping mask). An Adapter produces a lightweight **Footprints Index** (bulk, for outlines/filtering) plus per-map annotations (lazy, for draping), and from those two a **IIIF manifest** per map (for sharing with other viewers). Everything is static files.

Key decisions are recorded as ADRs in [docs/adr/](docs/adr/):
- [0001](docs/adr/0001-zero-backend-static-architecture.md) — zero-backend, static frontend + offline harvester
- [0002](docs/adr/0002-georeference-annotation-interchange.md) — Georeference Annotations as the interchange
- [0003](docs/adr/0003-stream-geojp2-front-box.md) — harvest GeoJP2 georeferencing by streaming the front box
- [0004](docs/adr/0004-build-new-on-allmaps-packages.md) — build new on Allmaps' MIT packages

## Stack

| Layer | Choice |
|-------|--------|
| Frontend | React + Vite + TypeScript (plain CSS), static SPA |
| Map engine | MapLibre GL JS |
| Draping | `@allmaps/maplibre` (`WarpedMapLayer`) |
| Footprints | in-memory GeoJSON, viewport-fit ranked + paged (≤25 drawn at once) |
| Basemap | OpenStreetMap raster tiles, desaturated and faded client-side (MapLibre raster paint) |
| Harvester | Node + TypeScript (shares the interchange types with the Explorer) |
| Hosting | Caddy static `file_server` on a VPS, auto-TLS (Let's Encrypt), CORS on `/manifests` and `/annotations`; atomic `rsync` releases |

The Explorer's core (Viewport Fit, filtering, Allmaps wiring) lives in framework-agnostic TypeScript modules; React is only the UI shell.

## Build & run

```bash
npm install
npm run dev   --workspace=@ime/explorer    # local dev server (Vite)
npm run build --workspace=@ime/explorer    # static site → explorer/dist/
```

The Explorer reads a Footprints Index, per-map annotations, per-map manifests and a Source Config (`source.json`) from `explorer/public/`. Generate them with the Memorix adapter, which writes to `adapters/beeldbank/out/<source>/`:

```bash
LIMIT=20000 CONC=4 npm run harvest   --workspace=@ime/adapter-beeldbank   # footprints.geojson + annotations/
npm run manifests --workspace=@ime/adapter-beeldbank                      # manifests/ + source.json (no network)
npm test          --workspace=@ime/adapter-beeldbank
```

Then copy `footprints.geojson`, `source.json`, `annotations/` and `manifests/` into `explorer/public/` and build. The build reads `source.json` for the panel name, start view, year range, source-link label and the page's `<head>` (title, social card, analytics tag). Manifests carry absolute URLs from the Source's `site.url`; `SITE_URL` overrides it.

VPS deploy steps are in [explorer/deploy/DEPLOY.md](explorer/deploy/DEPLOY.md).

## Adding a Source

### Your own Vitec (Memorix / Picturae) beeldbank

Archives that run their beeldbank on Vitec's Memorix platform (the Mediabank API) need **no code, only a config file**.

**Check first.** The harvester reads georeferencing from the GeoJP2 files, so it only works if the archive has already georeferenced its maps *in Memorix*: Assets flagged `isgeotiff: true`, north-up, in WGS84 (EPSG:4326). Open one Record in the API (`<api>/media/<recordId>?apiKey=<key>`) and look for an asset with `"isgeotiff": true`. If there is none, there is nothing to harvest; the maps need georeferencing first (for example in the [Allmaps Editor](https://editor.allmaps.org)). Projected (e.g. RD, EPSG:28992) or rotated GeoJP2s are refused with a message that names the problem.

**1. Find the values.** Open your archive's beeldbank in a browser, open the developer tools (Network tab) and search for an image or a record. You need:

| Setting | Where to find it | Groningen |
|---|---|---|
| `memorix.api` | requests to `…/mediabank/media` | `https://webservices.memorix.nl/mediabank` |
| `memorix.apiKey` | the `apiKey=` parameter of those requests (the site's own public key) | |
| `memorix.iiif` | image requests: everything before `/<asset-uuid>/full/…` | `https://images.memorix.nl/gra/iiif` |
| `memorix.download` | the download link of an asset | `https://images.memorix.nl/gra/download/mediabank` |
| `memorix.georefFilter` | a facet that selects georeferenced Records; list the facets at `<api>/config?meta=1`. Use `null` if there is none (slower: every Record is scanned) | `search_t_gegeorefereerd:ja` |
| `memorix.dateField` | the `field` name of the date in a Record's `metadata`, or a list in order of preference (the first that holds a year wins) | `["datum_vervaardiging", "jaar_uitgave", "date"]` |
| `memorix.detailUrl` | a Record's page on the beeldbank, with `{recordId}` and `{assetId}` | `https://www.beeldbankgroningen.nl/beelden/detail/{recordId}/media/{assetId}` |

**2. Write the config.** Copy [`adapters/beeldbank/sources/groningen.json`](adapters/beeldbank/sources/groningen.json) to `sources/<id>.json` and fill in the values above, plus:
- `provider`: the archive's name and homepage, the collection name and the language of titles (`nl`, `en`…). These end up in every IIIF manifest.
- `explorer`: the name shown in the panel, the start view (`center` as `[lng, lat]` and `zoom`), the `years` range of the date filter, the label of the link back to the archive, and `site` (public URL, page title, description, social-card text, optional `headHtml` for an analytics tag).

**3. Try a small sample, then the lot.**

```bash
export SOURCE=<id>
LIMIT=50 npm run harvest --workspace=@ime/adapter-beeldbank     # 50 maps, a minute or so
npm run manifests --workspace=@ime/adapter-beeldbank            # manifests/ + source.json
npm run check     --workspace=@ime/adapter-beeldbank            # every annotation parses in Allmaps
```

Look at `out/<id>/footprints.geojson`. If maps are missing or rejected, the harvester prints why (first failures are logged). Then run the full harvest (`LIMIT=20000 CONC=4`; it is resumable, so just re-run it if it is interrupted). Set `SITE_URL` if the public address differs from `site.url`.

The harvested annotations sit on the warped GeoTIFF. Optionally, put them on the original scan instead: `adapters/beeldbank/spike/gcp_match.py all` matches each original against its warp and writes annotations with fresh GCPs (hours; run it on a server). Check them with `spike/footcheck.py`, then swap them in before building manifests; a map without a match keeps its annotation on the warp:

```bash
RECOVERED=<gcp_match output>/annotations npm run recovered --workspace=@ime/adapter-beeldbank
npm run manifests --workspace=@ime/adapter-beeldbank
```

**4. Build the site.** Copy `footprints.geojson`, `source.json`, `annotations/` and `manifests/` from `out/<id>/` into `explorer/public/`, put your own `og-image.jpg` (1200×630) and `favicon.svg` there, and run `npm run build --workspace=@ime/explorer`. `explorer/dist/` is a static site you can host anywhere; the Caddy and rsync setup in [explorer/deploy/DEPLOY.md](explorer/deploy/DEPLOY.md) is one example. Serve `/manifests` and `/annotations` with CORS if you want other IIIF viewers to open them.

Be considerate of the archive's servers: the harvester already limits concurrency and retries politely, but ask the archive before a full run, and keep to their terms of use for the images.

**Any other collection:** write an adapter under `adapters/<source>/` that emits these static artifacts for the collection:
1. a **Footprints Index** (every map's outline polygon + minimal metadata + annotation URL),
2. one **Georeference Annotation** per map, and
3. one **IIIF manifest** per map at `manifests/<id>.json` — the Explorer's "Copy IIIF manifest link" points there. `adapters/beeldbank/src/manifest.ts` builds one from the first two artifacts and can be reused, and
4. a **Source Config** (`source.json`, type `SourceConfig` in `packages/interchange`).

The Explorer is unchanged. See `adapters/beeldbank/` for the reference implementation and [adapters/beeldbank/CONTEXT.md](adapters/beeldbank/CONTEXT.md) for how it maps a Picturae/Memorix collection onto the interchange.

## Prior art

A [survey of existing georeferenced-map explorers](docs/prior-art.md) found that none occupies this project's quadrant — open + zero-backend static + live-warp + relevance-ranked/capped + date/size-filtered + source-agnostic adapters. The closest, **Allmaps Explore**, lacks the selection/filter features and can't show Beeldbank; the tools that have ranking + filters are closed SaaS. See [ADR-0004](docs/adr/0004-build-new-on-allmaps-packages.md).

## License

[MIT](LICENSE) © 2026 Lieuwe Jongsma

Built on Allmaps' **MIT** packages (`@allmaps/maplibre`, `@allmaps/render`, `@allmaps/annotation`). The Allmaps *apps* (Explore, Viewer) are **GPL-3.0** and are referenced for technique only, never copied.
