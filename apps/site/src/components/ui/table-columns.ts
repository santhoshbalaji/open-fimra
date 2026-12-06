const measurement = /^[+−-]?\d[\d,.]*(?:\s*(?:%|MW|px|\(partial month\)))?$/;

export function numericColumns(rows: readonly (readonly (string | number | HTMLElement)[])[], columns: number) {
  return Array.from({ length: columns }, (_, column) => column).slice(1).filter(column => {
    const values = rows.map(row => row[column]).filter(value => value !== undefined && value !== "—" && value !== "No value");
    return values.length > 0 && values.every(value => typeof value === "number" ||
      typeof value === "string" && measurement.test(value));
  });
}
