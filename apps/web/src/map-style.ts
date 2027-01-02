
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
  levels: Level[];
}
