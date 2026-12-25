import type { Areas } from "../lib/portal/areas";
import { element } from "../lib/portal/dom";
import type { FireGroup } from "../lib/fire-map/publication";
import { openPicture, pictureKey, viewOf } from "./map/picture";
import { ageAt, noSeasonMarks, type Mark } from "./map/view";
import type { Time } from "./times";

type Options = Omit<Parameters<typeof openPicture>[1], "files">;

/** Show where the hotspots are, and follow the chosen time. The page works without it. */
export function marksPicture(figure: HTMLElement, areas: Areas | Promise<Areas>, options?: Options) {
  const link = figure.querySelector<HTMLAnchorElement>("[data-picture-link]")!;
  const key = figure.querySelector<HTMLElement>("[data-picture-key]")!;
  // The picture is hidden from screen readers and the keyboard, so the button stands beside it.
  const again = element("button", "Try the map again", "more");
  again.type = "button";
  again.addEventListener("click", () => {
    again.remove();
    link.replaceChildren();
    void open();
  });
  let draw: (() => void) | undefined;
  let chosen: { time: Time; wanted?: (group: FireGroup) => boolean };

  async function start() {
    if (!options) throw new Error("No bounds");
    const { version } = await areas;
    const [files, groups] = await Promise.all([version.indiaMap(), version.fireGroups("groups")]);
    const cutoff = Date.parse(version.snapshot.map_as_of);
    const picture = openPicture(link, { ...options, files });
    await picture.ready;
    draw = () => {
      const { time, wanted } = chosen;
      const day = time.key === "24h";
      const marks: Mark[] = time.key === "season" ? [] : groups
        .filter(group => (!day || group.day) && (!wanted || wanted(group)))
        .map(group => ({ group, count: day ? group.day!.hotspots : group.hotspots, age: ageAt(cutoff, group.last) }));
      picture.show({ marks, day });
      const { west, south, east, north } = viewOf(picture.frame());
      const seen = marks.filter(({ group: { lon, lat } }) => lon > west && lon < east && lat > south && lat < north);
      key.replaceChildren(...(time.key === "season" ? [noSeasonMarks] : pictureKey(seen)));
    };
    draw();
  }
  const open = () => start().catch(() => {
    link.replaceChildren(element("p", "The map could not load. The numbers and lists still work.", "note"));
    if (options) figure.append(again);
  });
  void open();

  return (time: Time, href: string, wanted?: (group: FireGroup) => boolean) => {
    chosen = { time, wanted };
    link.href = href;
    draw?.();
  };
}
