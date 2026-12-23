type Point = readonly number[];
type Rings = readonly (readonly Point[])[];

/** A point inside the widest part of the largest shape. An average of the corners can fall outside it. */
export function middleOf(polygons: readonly Rings[]): [number, number] | null {
  let widest = 0;
  let middle: [number, number] | null = null;
  const area = ([outer]: Rings) => Math.abs(outer.reduce((sum, [x, y], i) => {
    const [nextX, nextY] = outer[(i + 1) % outer.length];
    return sum + x * nextY - nextX * y;
  }, 0));
  const [largest] = [...polygons].filter(rings => rings[0]?.length).sort((a, b) => area(b) - area(a));
  if (!largest) return null;
  const heights = largest[0].map(([, y]) => y);
  const line = (Math.min(...heights) + Math.max(...heights)) / 2;
  const crossings = largest.flatMap(ring => ring.flatMap(([x, y], i) => {
    const [nextX, nextY] = ring[(i + 1) % ring.length];
    return y > line === nextY > line ? [] : [x + (line - y) / (nextY - y) * (nextX - x)];
  })).sort((a, b) => a - b);
  for (let i = 0; i + 1 < crossings.length; i += 2) {
    if (crossings[i + 1] - crossings[i] > widest) {
      widest = crossings[i + 1] - crossings[i];
      middle = [(crossings[i] + crossings[i + 1]) / 2, line];
    }
  }
  return middle;
}

/** Latitude first, the order that map apps and most GPS units accept. */
export const positionText = ([longitude, latitude]: readonly [number, number]) => `${latitude.toFixed(4)}, ${longitude.toFixed(4)}`;

/** The maps app of the phone or computer, with a pin at the position. */
export function mapsAppHref(position: readonly [number, number], agent: string) {
  const at = positionText(position).replace(" ", "");
  if (/Android/.test(agent)) return `geo:${at}?q=${at}`;
  if (/iPhone|iPad|Macintosh/.test(agent)) return `https://maps.apple.com/?ll=${at}&q=${at}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(at)}`;
}
