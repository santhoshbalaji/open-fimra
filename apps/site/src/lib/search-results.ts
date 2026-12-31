import type { PlaceSearchResult } from "./place-search";

export function showSearchResults(list: HTMLElement, results: readonly PlaceSearchResult[], fire: boolean) {
  const groups = Map.groupBy(results.entries(), ([, result]) => fire ? "Fire pages" : result.group ?? "Places");
  for (const [title, entries] of groups) {
    const group = document.createElement("div");
    group.setAttribute("role", "group");
    if (title === "Parks and tiger reserves") group.dataset.parkGroup = "";
    const groupLabel = document.createElement("div");
    groupLabel.id = `site-search-group-${entries[0][0]}`;
    groupLabel.className = "search-group-label";
    groupLabel.textContent = title;
    group.setAttribute("aria-labelledby", groupLabel.id);
    group.append(groupLabel);
    for (const [position, result] of entries) {
      const option = document.createElement("div");
      option.id = `site-search-option-${position}`;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", "false");
      option.dataset.position = String(position);
      const detail = document.createElement("small");
      detail.textContent = result.detail;
      option.append(result.label, detail);
      group.append(option);
    }
    list.append(group);
  }
}
