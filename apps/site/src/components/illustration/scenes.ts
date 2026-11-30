import satpura from "./satpura.json";

export const orbitSource = "NASA Earth Observatory · CelesTrak";
export const heroAlt = "Earth above the Indian Ocean with NOAA-20, a curved VIIRS scan band and small hotspots across forested hills.";
export const heroDescription = "NOAA-20 follows an archived descending track over India. VIIRS scans a swath about 3,040 km wide. The points show illustrative hotspot clusters in the central and eastern highlands, Western Ghats, north-east hills and Himalayan foothills.";
export const terrainSource = "Copernicus DEM GLO-30 · ESA WorldCover 2021";
export const passSteps = [
  {
    id: "approach", label: "1. Approach", scene: "pass-approach",
    alt: "A satellite moves south over India as faint scan lines appear behind it.",
    description: "NOAA-20 approaches the Satpura Range. VIIRS sweeps across the ground from side to side as the spacecraft moves south.",
  },
  {
    id: "scan", label: "2. Scan", scene: "pass-scan",
    alt: "Curved scan lines fill a cyan strip centred on the southbound ground track.",
    description: "Successive scan lines build a swath about 3,000 km across. VIIRS measures thermal radiation from each pixel along the swath.",
  },
  {
    id: "detect", label: "3. Detect", scene: "pass-hotspot",
    alt: "Small warm points appear across forested hills within the completed part of the scan.",
    description: "A thermal anomaly in the Satpura Range appears as one point among the detected hotspots. The pixel covers a much larger area than the source of the heat may occupy.",
  },
] as const;

export const terrainSteps = [
  {
    id: "footprint", label: "1. Footprint", scene: "terrain-1",
    alt: "A scan beam points to a square on a raised model of the Satpura Range.",
    description: "Place the nominal 375 m VIIRS pixel footprint on the Satpura terrain. The outline represents the area contributing to the thermal reading.",
  },
  {
    id: "trees", label: "2. Tree-cover share", scene: "terrain-2",
    alt: "A crisp outline encloses a 375 m footprint on shaded Satpura terrain. Green cells indicate tree cover.",
    description: `Tree cover occupies ${satpura.treeShare}% of the outlined 375 m footprint. The green cells show ESA WorldCover’s native 10 m tree class over shaded Copernicus elevation.`,
  },
  {
    id: "publish", label: "3. Publish", scene: "terrain-3",
    alt: "A hotspot marker sits at the centre of the checked footprint.",
    description: "The centre falls in a WorldCover tree cell, so the detection qualifies. At detailed zoom it appears as a point at that centre. At wider zooms it contributes to a count within a map cell.",
  },
] as const;
