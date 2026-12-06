import { fireList } from "../../components/fires/fire-list";
import { formatCount } from "../numbers";
import { firePageHref } from "../pages";
import { listFires, validId, type FireRow } from "./data";
import { fireLoadState, showPublicationTime } from "./view";

export function showDirectory(root: HTMLElement) {
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const form = find<HTMLFormElement>("[data-fire-filters]");
  const state = find<HTMLSelectElement>("#fire-state");
  const list = find("[data-fire-list]");
  const results = find("[data-fire-results]");
  const empty = find('[data-async="empty"] p span');
  const reset = find<HTMLButtonElement>("[data-fire-reset]");
  const more = find<HTMLButtonElement>("[data-fire-more]");
  const render = fireList(list);
  const pageSize = 24;
  let limit = pageSize;
  let items: FireRow[] = [];
  let request = 0;

  const lookup = find<HTMLFormElement>("[data-fire-lookup]");
  const id = find<HTMLInputElement>("#fire-id");
  const feedback = find("[data-lookup-feedback]");
  lookup.addEventListener("submit", event => {
    event.preventDefault();
    const value = id.value.trim().toUpperCase();
    if (validId(value)) {
      location.assign(firePageHref(value));
    } else {
      feedback.hidden = false;
      id.setAttribute("aria-invalid", "true");
      id.setAttribute("aria-describedby", "fire-lookup-feedback");
      feedback.id = "fire-lookup-feedback";
      id.focus();
    }
  });
  id.addEventListener("input", () => {
    feedback.hidden = true;
    id.removeAttribute("aria-invalid");
    id.removeAttribute("aria-describedby");
  });

  function update() {
    const filters = new FormData(form);
    const tier = filters.get("tier");
    const sort = filters.get("sort");
    const matched = items.filter(row => (!state.value || row.state_name === state.value) && (!tier || row.tier === tier));
    matched.sort((a, b) => (sort === "size" ? b.viirs_count - a.viirs_count : 0)
      || Date.parse(b.last_seen) - Date.parse(a.last_seen) || a.id.localeCompare(b.id));
    render(matched.slice(0, limit));
    list.hidden = !matched.length;
    more.hidden = matched.length <= limit;
    results.textContent = matched.length
      ? `Showing ${formatCount(Math.min(limit, matched.length))} of ${formatCount(matched.length)} fire pages. Hotspot counts cover each page’s first to last detection.` : "";
    empty.textContent = items.length ? "No fire pages match these filters. Try another state or tier."
      : "There are no tracked or large fire pages in this publication. Look up a fire by ID or check the Fire Map for recent detections.";
    reset.hidden = !items.length;
    fireLoadState(root, matched.length ? null : "empty");
  }

  form.addEventListener("submit", event => event.preventDefault());
  form.addEventListener("change", () => { limit = pageSize; update(); });
  reset.addEventListener("click", () => { form.reset(); limit = pageSize; update(); state.focus(); });
  more.addEventListener("click", () => {
    const next = limit;
    limit += pageSize;
    update();
    list.querySelectorAll<HTMLAnchorElement>("tbody a")[next]?.focus();
  });

  async function load(retry = false) {
    const current = ++request;
    const stopLoading = fireLoadState(root, "loading");
    try {
      const { items: rows, asOf, updatedAt } = await listFires(retry);
      if (request !== current) return;
      items = rows;
      const states = [...new Set(items.flatMap(row => row.state_name ? [row.state_name] : []))];
      states.sort((a, b) => a.localeCompare(b, "en-IN"));
      state.replaceChildren(new Option("All states", ""), ...states.map(name => new Option(name, name)));
      form.hidden = !items.length;
      showPublicationTime(find("[data-fire-as-of]"), asOf, updatedAt);
      update();
    } catch {
      if (request === current) fireLoadState(root, "error");
    } finally {
      stopLoading();
    }
  }
  root.querySelectorAll("[data-async-retry], [data-fire-retry]").forEach(button =>
    button.addEventListener("click", () => void load(true)));
  return load();
}
