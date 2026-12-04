const counts = new Intl.NumberFormat("en-IN");
const measurements = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 1 });

export const formatCount = (value: number) => counts.format(value);
export const formatMeasurement = (value: number) => measurements.format(value);
