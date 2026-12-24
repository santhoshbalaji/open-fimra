import { sharpPictureSource } from "../../lib/credits";
import { sharpEnabled } from "../../lib/fire-map/config";
import { isFull, pictureSearch, satelliteTileZoom, sharpSearch, sharpTileZoom, type Picture } from "../../lib/fire-map/satellite";
import { findPicture, listPictures, listSharpPictures, loadPictureTile, pictureDays, qualityIn } from "../../lib/fire-map/satellite-map";
import { choice } from "../draw";
import { drawTiles, viewOf, type Ground, type openPicture } from "./picture";

const ground = (picture: Picture): Ground => (ctx, frame) => {
  const load = (z: number) => (x: number, y: number) => loadPictureTile(picture, z, x, y);
  if (picture.product !== "S2") {
    const z = Math.min(satelliteTileZoom, Math.round(frame.zoom + 1));
    return drawTiles(ctx, frame, z, 256, load(z));
  }
  const z = Math.min(sharpTileZoom, Math.max(9, Math.round(frame.zoom + Math.log2(Math.min(devicePixelRatio, 2)))));
  return drawTiles(ctx, frame, z, 512, load(z));
};

/** Let the reader put the newest clear satellite picture under the outline. */
export function bindBackground(control: HTMLElement, map: ReturnType<typeof openPicture>, credit: HTMLElement) {
  const status = control.querySelector<HTMLElement>("[data-background-status]")!;
  const work = control.querySelector<HTMLElement>("[data-background-work]")!;
  const mapCredit = credit.textContent;
  /** Say what is on its way with a ring, or what came of it. */
  const say = (text: string, working = false) => {
    work.textContent = text;
    work.toggleAttribute("data-working", working);
  };
  let turn = 0;
  const show = choice(control, value => void change(value));

  async function change(value: string) {
    const current = ++turn;
    const stopped = () => current !== turn;
    status.textContent = "";
    say("");
    credit.textContent = mapCredit;
    if (value === "map") return map.ground();
    say("Looking for a clear picture.", true);

    let shown: Ground | undefined;
    let failed = false, sharpShown = false;
    async function open(sharp: boolean) {
      const frame = map.frame();
      const view = viewOf(frame);
      const [lng, lat] = [(view.west + view.east) / 2, (view.south + view.north) / 2];
      const pictures = await (sharp ? listSharpPictures(sharpSearch(lng, lat)) : listPictures(pictureSearch(lng, lat)));
      const found = await findPicture(pictures, 0, 1, picture => qualityIn(picture, view, frame.zoom), stopped);
      if (stopped() || !found || sharp && !isFull(found.result)) return;
      const next = ground(found.picture);
      if (sharp) say("Loading a sharper picture.", true);
      await map.ground(next);
      if (stopped()) return;
      shown = next;
      sharpShown = sharp;
      const { date } = found.picture;
      status.textContent = `${pictureDays.format(new Date(date))}. Not live. It cannot prove what burned.`;
      credit.textContent = `Boundaries: Survey of India. Picture: ${sharp ? sharpPictureSource(date) : "NASA GIBS (HLS, 30 m)"}`;
    }

    // The wide picture comes first, because the sharp one can take a while or stay away.
    const close = sharpEnabled && map.frame().zoom >= 9;
    for (const sharp of close ? [false, true] : [false]) {
      if (sharp && shown) say("Looking for a sharper picture.", true);
      try {
        await open(sharp);
      } catch {
        failed = true;
        if (!stopped()) await map.ground(shown).catch(() => {});
      }
      if (stopped()) return;
    }
    if (shown) return say(!close || sharpShown ? "" : failed ? "Sharper picture not available now." : "No clear sharper picture here.");
    show("map");
    say(failed ? "Satellite picture not available now." : "No clear picture found for this area.");
  }
  control.hidden = false;
}
