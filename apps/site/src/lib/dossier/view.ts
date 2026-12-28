import { element } from "../portal/dom";
import { snapshotLabel } from "../timestamps";

export function when(date: string) {
  return Object.assign(element("time", snapshotLabel(date)), { dateTime: date });
}
