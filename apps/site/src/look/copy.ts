/** Copy a text and say so in the status line, or show the text when the browser refuses. */
export async function copyText(text: string, status: HTMLElement, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    status.textContent = done;
  } catch {
    status.textContent = `Couldn’t copy. Select and copy this: ${text}`;
  }
}
