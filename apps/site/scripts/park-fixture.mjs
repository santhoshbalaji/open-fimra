export async function parkFixture(root, writeObject, asOf) {
  const put = async (name, value) => (await writeObject(root, name, JSON.stringify(value))).path;
  const countedArea = { type: "Polygon", coordinates: [[[78.27, 22.32], [78.56, 22.32],
    [78.56, 22.59], [78.27, 22.59], [78.27, 22.32]]] };
  const parks = [];
  for (const [slug, name, aliases, districts, count] of [
    ["demo-park", "Demo National Park", ["Example Grove"], ["9999"], 30],
    ["quiet-park", "Quiet Tiger Reserve", ["Demo Reserve"], ["10000"], 0],
  ]) {
    const file = await put(slug + ".json", {
      schema_version: 1, slug, counted_area: countedArea, last_24h: [0, 0, null], last_7d: [count, 2, 0],
      season_to_date: [count + 3, 6, 1], seasons: { 2023: [0, 0, 0], 2024: [count, 1, null], 2025: [count + 3, 6, 1] },
      months: { "2024-02": [0, 0, 0], "2025-03": [count, 1, null], "2025-11": [1, 0, 0],
        "2026-03": [count, 5, 1], "2026-04": [2, 1, 0] },
    });
    parks.push({ slug, name, aliases, kind: count ? "national park" : "tiger reserve", states: ["999"], districts,
      middle: [78.41, 22.45], bounds: [78.27, 22.32, 78.56, 22.59], area_km2: 300, file });
  }
  return put("index.json", {
    schema_version: 1, as_of: asOf, current_season: 2025, columns: ["inside", "near_10km", "other_land_estimate"],
    month_coverage: { "2024-02": null, "2025-03": null, "2025-11": null, "2026-03": null, "2026-04": "2026-04-14T10:00:00Z" },
    parks,
  });
}
