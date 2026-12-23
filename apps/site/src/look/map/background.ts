import { pictureSearch, satelliteTileZoom, type Picture } from "../../lib/fire-map/satellite";
import { findPicture, listPictures, loadPictureTile, pictureDays, qualityIn } from "../../lib/fire-map/satellite-map";
import { choice } from "../draw";
import { drawTiles, viewOf, type Ground, type openPicture } from "./picture";

const ground = (picture: Picture): Ground => (ctx, frame) => {
  const z = Math.min(satelliteTileZoom, Math.round(frame.zoom + 1));
  return drawTiles(ctx, frame, z, 256, (x, y) => loadPictureTile(picture, z, x, y));
};

/** Let the reader put the newest clear satellite picture under the outline. */
export function bindBackground(control: HTMLElement, map: ReturnType<typeof openPicture>, credit: HTMLElement) {
  const status = control.querySelector<HTMLElement>("[data-background-status]")!;
  const mapCredit = credit.textContent;
  let turn = 0;
  const show = choice(control, value => void change(value));

  async function change(value: string) {
    const current = ++turn;
    status.textContent = "";
    credit.textContent = mapCredit;
    if (value === "map") return map.ground();
    status.textContent = "Looking for a clear picture.";
    try {
      const frame = map.frame();
      const view = viewOf(frame);
      const pictures = await listPictures(pictureSearch((view.west + view.east) / 2, (view.south + view.north) / 2));
      const found = await findPicture(pictures, 0, 1, picture => qualityIn(picture, view, frame.zoom), () => current !== turn);
      if (current !== turn) return;
      if (!found) {
        show("map");
        status.textContent = "No clear picture found for this area.";
        return;
      }
      await map.ground(ground(found.picture));
      if (current !== turn) return;
      status.textContent = `${pictureDays.format(new Date(found.picture.date))}. Not live. It cannot prove what burned.`;
      credit.textContent = "Boundaries: Survey of India. Picture: NASA GIBS (HLS, 30 m)";
    } catch {
      if (current !== turn) return;
      show("map");
      status.textContent = "Satellite picture not available now.";
      await map.ground().catch(() => {});
    }
  }
  control.hidden = false;
}
