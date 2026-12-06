export function sparkPoints(counts: readonly number[]) {
  const maximum = Math.max(1, ...counts);
  return counts.map((count, index) => [2 + 196 * index / Math.max(1, counts.length - 1), 32 - 29 * count / maximum]);
}
