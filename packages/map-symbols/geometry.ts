export type MarkShape = 'circle' | 'square' | 'diamond' | 'triangle' | 'cross';

export const sensorMarks = {
  viirs: { shape: 'circle' },
  modis: { shape: 'square' },
  sentinel3: { shape: 'diamond' },
  meteosat: { shape: 'triangle', dash: [2.5, 2] },
} satisfies Record<string, { shape: MarkShape; dash?: number[] }>;

export type Sensor = keyof typeof sensorMarks;

/** A closed SVG path for a map mark, also suitable for Canvas Path2D. */
export function markPath(shape: MarkShape, centre: number, radius: number): string {
  const start = centre - radius;
  const end = centre + radius;
  const diameter = 2 * radius;
  switch (shape) {
    case 'circle':
      return `M${centre} ${start}a${radius} ${radius} 0 1 1 0 ${diameter}a${radius} ${radius} 0 1 1 0 ${-diameter}Z`;
    case 'square':
      return `M${start} ${start}H${end}V${end}H${start}Z`;
    case 'triangle':
      return `M${centre} ${start}L${end} ${end}H${start}Z`;
    case 'diamond':
      return `M${centre} ${start}L${end} ${centre} ${centre} ${end} ${start} ${centre}Z`;
    case 'cross': {
      const low = centre - radius / 3;
      const high = centre + radius / 3;
      return `M${low} ${start}H${high}V${low}H${end}V${high}H${high}V${end}H${low}V${high}H${start}V${low}H${low}Z`;
    }
  }
}
