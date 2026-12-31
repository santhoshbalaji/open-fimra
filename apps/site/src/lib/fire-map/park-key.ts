export const parkSlug = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
export const parkSaveKey = (slug: string) => `park:${slug}`;
export const savedParkSlug = (key: string) => key.startsWith("park:") && parkSlug(key.slice(5)) ? key.slice(5) : undefined;
