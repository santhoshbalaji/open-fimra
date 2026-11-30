export const orbitSource = "NASA Earth Observatory · Natural Earth";
export const terrainSource = "Copernicus DEM GLO-30 · ESA WorldCover 2021";
export const passSteps = [
  {
    id: "approach", label: "1. Approach", scene: "pass-approach",
    alt: "A satellite approaches India from the north over a narrow band of scan lines.",
    description: "NOAA-20 approaches the Satpura Range. VIIRS sweeps across the ground from side to side as the spacecraft moves south.",
  },
  {
    id: "scan", label: "2. Scan", scene: "pass-scan",
    alt: "A cyan band of scan lines extends south with the orbit.",
    description: "Successive scan lines build a swath about 3,000 km across. VIIRS measures thermal radiation from each pixel along the swath.",
  },
  {
    id: "detect", label: "3. Detect", scene: "pass-hotspot",
    alt: "A warm dot appears over the Satpura Range within the completed part of the scan.",
    description: "A pixel in the Satpura Range is hotter than its surroundings. The marked hotspot is a possible fire. The pixel covers a much larger area than the source of the heat may occupy.",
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
    alt: "Green and neutral cells divide the footprint into tree cover and other land cover.",
    description: "Tree cover (ESA WorldCover 2021) identifies the part of the footprint mapped as trees. The inset grid shows a simplified sample of the 10 m classification used to estimate the share.",
  },
  {
    id: "publish", label: "3. Publish", scene: "terrain-3",
    alt: "A hotspot marker sits at the centre of the checked footprint.",
    description: "At detailed zoom the qualifying detection appears as a point at the pixel centre. At wider zooms it contributes to a count within a map cell.",
  },
] as const;
