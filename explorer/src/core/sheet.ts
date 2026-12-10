// Bottom sheet on narrow screens (≤ 760 px), after Atlas Westerwolde: three heights. Keep in step
// with --sheet in index.css.
export type SheetState = "low" | "half" | "full";

export const SHEET_BREAKPOINT = 760;

export const sheetHeights = (vh: number): Record<SheetState, number> => ({
  low: 124,
  half: vh * 0.55,
  full: vh - 56,
});

// After letting go of the grip: the state whose height is nearest to the dragged height.
export function nearestSheet(h: number, vh: number): SheetState {
  const all = Object.entries(sheetHeights(vh)) as [SheetState, number][];
  return all.reduce((a, b) => (Math.abs(b[1] - h) < Math.abs(a[1] - h) ? b : a))[0];
}

export const isNarrow = () => window.matchMedia(`(max-width: ${SHEET_BREAKPOINT}px)`).matches;
