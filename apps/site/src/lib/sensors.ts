import { sensorMarks, type Sensor } from "../../../../packages/map-symbols/geometry";
export { markPath, sensorMarks, type Sensor } from "../../../../packages/map-symbols/geometry";

export const sensorLabels: Record<Sensor, string> = {
  viirs: "VIIRS",
  modis: "MODIS",
  sentinel3: "Sentinel-3",
  meteosat: "Meteosat",
};
export const sensors = Object.keys(sensorMarks) as Sensor[];
export const sensorColour = (sensor: Sensor) => `var(--chart-series-${sensors.indexOf(sensor) + 1})`;
