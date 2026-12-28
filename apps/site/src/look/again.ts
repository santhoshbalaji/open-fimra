/** Fill a part of a page. When it does not load, say so in that place and offer to ask again. */
export function ask(board: HTMLElement, name: string, read: () => Promise<HTMLElement | null | undefined | void>) {
  const box = board.querySelector<HTMLElement>(`[data-again="${name}"]`)!;
  const button = box.querySelector("button")!;
  async function load() {
    const byHand = document.activeElement === button;
    button.setAttribute("aria-disabled", "true");
    try {
      const section = await read();
      box.hidden = true;
      // The button is gone, so the keyboard goes on from what came in its place.
      const heading = byHand && section && (
        [...section.querySelectorAll<HTMLElement>("h2, h3")].find(title => !title.closest("[hidden]")) ?? section.querySelector("summary")
      );
      if (heading) {
        if (section instanceof HTMLDetailsElement && !heading.closest("summary")) section.open = true;
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
    } catch {
      box.hidden = false;
    } finally {
      button.removeAttribute("aria-disabled");
    }
  }
  button.onclick = () => { if (!button.hasAttribute("aria-disabled")) void load(); };
  return load();
}
