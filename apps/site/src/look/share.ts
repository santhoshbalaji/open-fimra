import { setLink } from "../lib/portal/dom";
import { countAction } from "../lib/visit";
import { copyLink, copyText } from "./copy";
import { mapsAppHref, positionText } from "./position";

type Share = { title: string; message: string; address: string | (() => string) };

export function bindShare(button: HTMLButtonElement, status: HTMLElement, share: Share, position?: readonly [number, number]) {
  const { title, address } = share;
  const message = `${share.message} Not confirmed.${position ? ` Position ${positionText(position)}.` : ""}`;
  button.onclick = () => {
    const url = typeof address === "function" ? address() : address;
    if (!navigator.share) return void copyLink(`${message} ${url}`, status, "Details and link copied.");
    // Closing the share sheet also rejects, and needs no message.
    navigator.share({ title, text: message, url }).then(() => countAction("Link shared"), () => {});
  };
}

/** Ways to take a position to another app or person. Nothing leaves this page before the reader chooses one. */
export function bindPosition(part: HTMLElement, position: readonly [number, number], share: Share) {
  const status = part.querySelector<HTMLElement>("[data-copied]")!;
  status.textContent = "";
  const maps = part.querySelector<HTMLAnchorElement | HTMLTemplateElement>("[data-maps-app]")!;
  setLink(maps, mapsAppHref(position, navigator.userAgent)).rel = "noreferrer";
  part.querySelector<HTMLButtonElement>("[data-copy-position]")!.onclick = () => void copyText(positionText(position), status, "Position copied.");
  const button = part.querySelector<HTMLButtonElement>("[data-share]");
  if (button) bindShare(button, status, share, position);
  part.hidden = false;
}
