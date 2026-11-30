import mapTokens from "../../../../docs/design-system/map-tokens.json";

const { densityRamp } = mapTokens;

// The archive runs on a larger count scale than the weekly map.
export const seasonHeat = [1, 12, 55, 200];
export const weeklyHeat = densityRamp.thresholds;

export function heat(count: number, thresholds: number[]) {
  const index = thresholds.findLastIndex(threshold => count >= threshold);
  // Both archive panels use a fixed night basemap.
  return densityRamp.dark[Math.max(0, index)];
}
