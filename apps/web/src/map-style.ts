
interface Level {
  hierarchy: string;
  depth: number;
  slug: string;
  labels: { en: string; hi?: string };
}
export interface WorkspaceMap {
  version: string;
  boundary: [number, number, number, number] | null;
  jurisdiction?: WorkspaceMap['boundary'];
  /** The state's code when the department has no state map of its own, so the public map's pictures show it. */
  pictureState?: string | null;
  levels: Level[];
}
