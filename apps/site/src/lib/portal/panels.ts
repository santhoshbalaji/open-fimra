import { setStatusTone } from "../../components/ui/icons";
import { sayWhenSlow } from "../slow";
import { snapshotLabel } from "../timestamps";

export function elapsed(iso: string, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ${minutes % 60} min ago` : `${Math.floor(hours / 24)} d ${hours % 24} h ago`;
}

export function publishCutoff(board: HTMLElement, cutoff: string) {
  const update = () => {
    for (const row of board.querySelectorAll<HTMLElement>("[data-cutoff]")) {
      const time = row.querySelector("time");
      if (time) {
        time.dateTime = cutoff;
        time.textContent = snapshotLabel(cutoff);
      }
      const pill = row.querySelector(".status-pill");
      if (pill) {
        pill.querySelector("[data-feed-label]")!.textContent = "Updated " + elapsed(cutoff);
        setStatusTone(pill, Date.now() - Date.parse(cutoff) > 2 * 3_600_000 ? "warn" : "ok", "clock");
      }
      row.hidden = false;
    }
  };
  update();
  setInterval(update, 60_000);
}

export function loadPanel(board: HTMLElement, name: string, read: (content: HTMLElement) => Promise<unknown>) {
  const panel = board.querySelector<HTMLElement>(`[data-panel="${name}"]`)!;
  const content = panel.querySelector<HTMLElement>(":scope > [data-panel-content]")!;
  const loading = panel.querySelector<HTMLElement>(":scope > [data-async=loading]")!;
  const error = panel.querySelector<HTMLElement>(":scope > [data-async=error]")!;
  const retry = error.querySelector<HTMLButtonElement>("[data-async-retry]")!;
  async function load() {
    loading.hidden = panel.hasAttribute("data-built") && !document.documentElement.hasAttribute("data-requested-window");
    error.hidden = true;
    const done = sayWhenSlow(loading.querySelector<HTMLElement>("p span"));
    try {
      await read(content);
      content.hidden = false;
      panel.dataset.loaded = "";
    } catch {
      error.hidden = false;
    } finally {
      done();
      loading.hidden = true;
    }
  }
  retry.addEventListener("click", () => void load());
  return load();
}
