import { copyText } from "./copy";
import { mapsAppHref, positionText } from "./position";

/** Ways to take a position to another app or person. Nothing leaves this page before the reader chooses one. */
export function bindPosition(part: HTMLElement, position: readonly [number, number], share: { title: string; message: string; address: string }) {
  const { title, address } = share;
  const status = part.querySelector<HTMLElement>("[data-copied]")!;
  const text = positionText(position);
  const message = `${share.message} Not confirmed. Position ${text}.`;
  status.textContent = "";
  part.querySelector<HTMLAnchorElement>("[data-maps-app]")!.href = mapsAppHref(position, navigator.userAgent);
  part.querySelector<HTMLButtonElement>("[data-copy-position]")!.onclick = () => void copyText(text, status, "Position copied.");
  part.querySelector<HTMLButtonElement>("[data-share]")!.onclick = () => {
    if (!navigator.share) return void copyText(`${message} ${address}`, status, "Details and link copied.");
    // Closing the share sheet also rejects, and needs no message.
    navigator.share({ title, text: message, url: address }).catch(() => {});
  };
  part.hidden = false;
}
