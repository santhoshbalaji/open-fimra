import { countAction } from "../lib/visit";

/** Copy a text and say so in the status line, or show the text when the browser refuses. */
export async function copyText(text: string, status: HTMLElement, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    status.textContent = done;
    return true;
  } catch {
    status.textContent = `Couldn’t copy. Select and copy this: ${text}`;
    return false;
  }
}

export async function copyLink(text: string, status: HTMLElement, done: string) {
  if (await copyText(text, status, done)) countAction("Link shared");
}
