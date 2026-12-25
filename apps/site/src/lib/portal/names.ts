import { commonNames } from "./district-names.ts";

export const words = (query: string) => query.toLowerCase().normalize("NFKD")
  .replace(/\p{Mark}/gu, "").replace(/[^\x00-\x7F]/g, "").match(/[a-z0-9]+/g) ?? [];

/** Match the start of each word, or of the name without its spaces and hyphens. A number can also be the start of the code. */
export function matchesName(query: string, name: string, code = "") {
  const typed = words(query), parts = words(name);
  if (!typed.length) return false;
  return typed.every(term => /^\d+$/.test(term) && code.startsWith(term) || parts.some(part => part.startsWith(term)))
    || parts.some((_, i) => parts.slice(i).join("").startsWith(typed.join("")));
}

const spellings = Object.entries(commonNames).flatMap(([code, names]) => names.map(name => ({ code, name })));
/** Find districts by a common or former name. The first match names each district. */
export function commonlyCalled(query: string) {
  // Two letters fit too many names.
  if (words(query).join("").length < 3) return [];
  const found = new Map<string, string>();
  for (const { code, name } of spellings) if (!found.has(code) && matchesName(query, name)) found.set(code, name);
  return [...found];
}
