import type { PublishedVersion } from "../lib/fire-map/publication";

/** The publication names the rule that its large fires follow. Without a name it is the older one. */
export const byForestSurveyRule = ({ snapshot }: Pick<PublishedVersion, "snapshot">) => snapshot.large_rule === "fsi-3-viirs-one-pass";

/** Show the words for the rule of this publication. */
export function showRule(root: ParentNode, version: PublishedVersion) {
  for (const part of root.querySelectorAll<HTMLElement>("[data-rule]")) part.hidden = (part.dataset.rule === "fsi") !== byForestSurveyRule(version);
}
