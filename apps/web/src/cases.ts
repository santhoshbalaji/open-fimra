import type { OverlayMatch } from './boundary-overlays';
import type { Detection } from './detections';
import { translate } from './language';
import type { WorkBucket } from './work/work';

export const queueLabels = { unit: 'My area', edge_review: 'Near the tree cover boundary', triage: 'Needs a unit' };
export const alertGroupLabels = { active: 'Active cases', overdue: 'Overdue cases', pending_reports: 'Waiting for a report' };
export const stepLabel = (key: string) => translate(key.charAt(0).toUpperCase() + key.slice(1).replaceAll('_', ' '));
type Queue = keyof typeof queueLabels;
export interface AlertAssignment { unitId: string; unitName: string; reason: string; actor: string; at: string; action?: 'assign' | 'transfer' }
export interface DispatchUnit { id: string; name: string; hierarchyId: string; path: string; boundaryVersionId: string | null }
export interface SupportRequest { id: string; unit: DispatchUnit; reason: string; at: string }
/** The person leading the response, chosen from the duty list. */
export interface CaseLead { id: string; name: string; note: string; at: string; by: string }

export interface AlertRow extends Detection {
  id: string;
  detection_id: string;
  incident_id?: string | null;
  status: string;
  step_label: string;
  step_time: string;
  overdue: boolean;
  due_at?: string | null;
  can_assign?: boolean;
  can_transfer?: boolean;
  dispatch_lead?: DispatchUnit | null;
  dispatch_support?: DispatchUnit[];
  original_dispatch?: { rule: { name: string } | null; candidates: DispatchUnit[]; ruleCandidates: string[] };
  support_requests?: SupportRequest[];
  assignment?: AlertAssignment | null;
  overlay_matches?: OverlayMatch[];
  next_action?: string;
  next_step?: string | null;
  queue: Queue;
  meteosat_evidence?: boolean;
  bucket?: WorkBucket | null;
  large?: boolean;
  lead?: CaseLead | null;
  incident_hotspots?: number;
}
export interface AlertPage { items: AlertRow[]; counts: Partial<Record<Queue, number>>; canReview: boolean; nextCursor?: string }

/** The smallest named place of a case: its beat, else its range or division. */
export function casePlace(row: Pick<Detection, 'beat_name' | 'range_name' | 'division_name'>): string {
  return row.beat_name || row.range_name || row.division_name || translate('Needs a unit');
}
