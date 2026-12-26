import type { Areas } from "../lib/portal/areas";
import { element } from "../lib/portal/dom";
import type { FireGroup } from "../lib/fire-map/publication";
import type { Months } from "../lib/fire-map/months";
import { css } from "./map/colours";
import { readMonth } from "./map/dots";
import { openPicture, pictureKey, viewOf } from "./map/picture";
import { ageAt, keyItem, noSeasonMarks, type Mark } from "./map/view";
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
  let chosen: { time?: Time; month?: { months: Months; key: string; words: string }; wanted?: (group: FireGroup) => boolean; fires?: { marks: Mark[]; words: string } };

  async function start() {
    if (!options) throw new Error("No bounds");
    const { version } = await areas;
    const [files, groups] = await Promise.all([version.indiaMap(), version.fireGroups("groups")]);
    const cutoff = Date.parse(version.snapshot.map_as_of);
    // A part of the page that is put away has no size yet.
    if (!link.clientWidth) await new Promise<void>(resolve => {
      const watch = new ResizeObserver(() => { if (link.clientWidth) { watch.disconnect(); resolve(); } });
      watch.observe(link);
    });
    const picture = openPicture(link, { ...options, files });
    await picture.ready;
    async function drawMonth({ months, key: month, words }: NonNullable<typeof chosen.month>) {
      const asked = chosen;
      let paint: Awaited<ReturnType<typeof readMonth>> | undefined;
      try { paint = await readMonth(months, month, picture.frame()); } catch { /* The numbers and lists still work. */ }
      if (asked !== chosen) return;
      picture.show({ paint: paint && ((ctx, frame) => paint(ctx, frame, { colour: css("past"), edge: css("map-edge"), scale: frame.zoom < 5 ? .8 : 1 })) });
      key.replaceChildren(...paint ? [keyItem("past", `Heat in ${words}`), element("span", "Dots can overlap")]
        : [element("span", "The dots could not load. The numbers and lists still work.")]);
    }
    draw = () => {
      if (chosen.month) return void drawMonth(chosen.month);
      if (chosen.fires) {
        picture.show({ marks: chosen.fires.marks });
        key.replaceChildren(keyItem("past", chosen.fires.words), element("span", "Dots can overlap"));
        return;
      }
      const { wanted } = chosen, time = chosen.time!;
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

  return {
    show(time: Time, href: string, wanted?: (group: FireGroup) => boolean) {
      chosen = { time, wanted };
      link.href = href;
      draw?.();
    },
    /** Show one dot for each fire. */
    fires(marks: Mark[], words: string, href: string) {
      chosen = { fires: { marks, words } };
      link.href = href;
      draw?.();
    },
    /** Show the dots of a past month. */
    month(months: Months, month: string, words: string, href: string) {
      chosen = { month: { months, key: month, words } };
      link.href = href;
      draw?.();
    },
  };
}
