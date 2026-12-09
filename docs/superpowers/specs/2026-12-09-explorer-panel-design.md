# Explorer panel redesign — short design (2026-12-09)

**Why.** With many stacked maps the chooser list (full descriptions) pushed the selected-map card
off screen; the year slider gave no sense of where the maps sit in time; a draped map could not be
shared; controls mixed browser-blue with the pink accent; rounded UI clashed with the square map frames.

**Goals.** Selected map and chooser visible without scrolling. Year filter shows distribution.
Draped map shareable by URL. One visual language: pink accent, right angles.

**Non-goals.** No new data, no change to ranking/paging logic, no i18n, no mobile layout.
Pink outlines on the map stay exactly as they are.

**Approaches considered.**
1. Keep one left panel, reorder and restyle (chosen: smallest change, keeps the map dominant).
2. Split into left filters + right detail panel (rejected: collides with place search, eats map).
3. Bottom drawer for the selected map (rejected: desktop-first tool, vertical space is scarcer).

**Design.**
- Selected card ("On the map") sits directly under the header, above the chooser; holds thumbnail,
  title (3-line clamp, More/Less), opacity (as %), Show/Hide outlines, copy link, copy IIIF, Beeldbank.
- While a map is draped the filters collapse to one summary line with a "Filters" toggle.
- Without a draped map, opacity and Hide outlines stay in the panel; the button is disabled.
- Chooser ("N maps here") and a new "Maps in view" list: thumbnail + 2-line title + year · size.
  Hovering a row highlights its outline (ink, not blue).
- Year filter: histogram (25-year bins, sqrt scale) above the slider, century chips + All.
- `?map=<id>` in the URL: restored on load (drape + fit bounds), kept in sync via replaceState.
- Panel collapses to its title bar.
- Style: border-radius 0 everywhere, square slider thumbs, all controls pink, ink for secondary marks.

**Left to the builder (my calls).** List thumbnails use the georeferenced IIIF image (one request,
no Memorix lookup per row); the card keeps the original scan.
