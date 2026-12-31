import { link } from "./portal/dom";
import { countAction } from "./visit";

/**
 * Save the file behind a link. Browsers ignore the download attribute on a link to another host and
 * open the file instead, so the page reads the file first and saves its own copy.
 */
export async function saveFile(event: MouseEvent, anchor: HTMLAnchorElement, status: Element, inline = true) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
  if (anchor.dataset.openDirectly) return;
  if (!inline || anchor.origin === location.origin) {
    countAction("File downloaded");
    return;
  }
  event.preventDefault();
  if (anchor.getAttribute("aria-busy") === "true") return;
  status.textContent = "Downloading " + anchor.textContent;
  anchor.setAttribute("aria-busy", "true");
  try {
    const response = await fetch(anchor.href, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error("Download unavailable");
    const url = URL.createObjectURL(await response.blob());
    const file = link("", url);
    file.download = anchor.download;
    file.click();
    countAction("File downloaded");
    // Safari can still be reading the copy a few seconds after the click.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    status.textContent = "Download ready.";
  } catch {
    status.textContent = "Download unavailable. Select the link again to open the file directly.";
    anchor.dataset.openDirectly = "true";
  } finally {
    anchor.removeAttribute("aria-busy");
  }
}

/** A link that saves its file under `name` and reports in `status`. */
export function fileLink(label: string, href: string, name: string, status: Element) {
  const anchor = link(label, href);
  anchor.download = name;
  anchor.addEventListener("click", event => void saveFile(event, anchor, status));
  return anchor;
}
