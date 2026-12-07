import { translate } from './language';
import { Location } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, DestroyRef, ElementRef, TemplateRef, afterRenderEffect, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmSelectImports } from '@spartan-ng/helm/select';
import { EMPTY, expand, finalize, reduce } from 'rxjs';
import type { AlertRow } from './alert-queue';
import { AuthService } from './auth';
import { filterPeriodLabel } from './dashboard-filters';
import { classes, type ForestClass } from './detections';
import { ShellListScroll } from './shell-list-scroll';
import { ShellNavigation, recordId } from './shell-navigation';
import { DataTable, type TableColumn, type TablePage, type TablePosition } from './ui/data-table';
import { SidePanel } from './ui/side-panel';
import { StateRegion, type DataState } from './ui/state-region';
import { StatusBadge } from './ui/status-badge';
import { Timeline } from './ui/timeline';
import { IncidentIntake } from './incident-intake';
import { IncidentMembership } from './incident-membership';
import { Workflow } from './workflow';
import { workspaceFormat } from './workspace-format';

type PublicEventDecision = 'suggested' | 'confirmed' | 'rejected';

interface PublicOutcome {
  outcome: string;
  verified_on: string;
  area_class?: string | null;
}

interface IncidentPublicEvent {
  id: string;
  decision: PublicEventDecision;
  publicOutcome?: PublicOutcome | null;
  evidence: 'member' | 'space_time' | null;
  status: string;
  updatedAt: string;
  url: string;
}

export interface IncidentRow {
  id: string;
  status: string;
  step_label: string;
  step_time: string;
  activity_at: string;
  overdue: boolean;
  terminal: boolean;
  merged_into: string | null;
  alert_count: number;
  public_events?: IncidentPublicEvent[] | null;
  public_outcome_sharing?: boolean | null;
  can_review_public_events?: boolean | null;
  first_observed_at: number;
  last_observed_at: number;
  beat_names: string[];
  division_names: string[];
  /** West, south, east and north of the member alerts you can see. */
  bounds: [number, number, number, number] | null;
}
interface Page<Row> { items: Row[]; total: number; nextCursor?: string }
export interface IncidentFocus { id: string; points: [number, number][]; bounds: [number, number, number, number] | null }

@Component({
  selector: 'fimra-incidents',
  imports: [HlmSelectImports, DataTable, HlmButton, HlmInput, RouterLink, ShellListScroll, SidePanel, StateRegion, StatusBadge, Timeline, IncidentIntake, IncidentMembership, Workflow],
  templateUrl: './incidents.html',
  styleUrl: './incidents.css',
  host: { class: 'block h-full min-w-0' }
})
export class Incidents {
  protected readonly msg = translate;
  readonly endpoint = input.required<string>();
  readonly now = input.required<number>();

  protected readonly navigation = inject(ShellNavigation);
  protected readonly alertLink = (id: string) => this.navigation.href('/monitor/alerts', { alert: id });
  protected readonly incidentLink = (id: string) => this.navigation.href('/monitor/incidents', { incident: id });
  private readonly http = inject(HttpClient);
  private readonly destroyRef = inject(DestroyRef);
  private readonly auth = inject(AuthService);
  private readonly location = inject(Location);
  protected readonly incidentsUrl = computed(() => this.endpoint() + '/incidents');
  protected readonly selectedId = computed(() => recordId(this.navigation.query().get('incident')));
  protected readonly memberId = computed(() => recordId(this.navigation.query().get('member')));
  private readonly query = this.navigation.query;
  protected readonly cursor = computed(() => this.query().get('cursor'));
  private readonly sort = computed(() => this.query().get('sort') === 'activity-asc' ? 'activity-asc' : 'activity-desc');
  private readonly hours = computed(() => this.query().get('hours') ?? '168');
  private readonly forest = computed(() => this.query().get('class') as ForestClass | null);
  private readonly unit = computed(() => this.query().get('unitPath'));
  protected readonly publicLinkOptions = [
    { value: 'all', label: 'All incidents' },
    { value: 'linked', label: 'With a confirmed link' },
    { value: 'unlinked', label: 'Without a confirmed link' },
  ];
  protected readonly publicEventsFilter = computed(() => this.query().get('publicEvents') ?? '');
  protected readonly publicLinkLabel = computed(() => translate(
    this.publicLinkOptions.find(option => option.value === this.publicEventsFilter())?.label ?? 'All incidents'));
  protected readonly publicEventLabels: Record<PublicEventDecision, string> = {
    suggested: 'Suggested link', confirmed: 'Confirmed link', rejected: 'Rejected link'
  };
  protected readonly groundOutcomes = [
    { value: 'vegetation_fire', label: 'Vegetation fire confirmed' },
    { value: 'not_vegetation_fire', label: 'Not a vegetation fire' },
    { value: 'agricultural_or_controlled', label: 'Agricultural or controlled burning' },
    { value: 'unverified', label: 'Could not be verified' },
  ];
  protected readonly groundAreaClasses = [
    { value: 'under_1_ha', label: 'Under 1 ha' },
    { value: '1_to_under_10_ha', label: '1 to under 10 ha' },
    { value: '10_to_under_100_ha', label: '10 to under 100 ha' },
    { value: '100_ha_or_more', label: '100 ha or more' },
  ];
  protected readonly verificationDateLimit = computed(() => new Date(this.now()).toISOString().slice(0, 10));
  protected readonly publicEventDate = (event: IncidentPublicEvent) => new Date(event.updatedAt);
  protected readonly reviewingPublicEvent = signal(false);
  private readonly reviewError = signal<{ url: string; message: string } | null>(null);
  protected readonly publicEventError = computed(() => {
    const error = this.reviewError();
    return error?.url === this.incidentsUrl() + '/' + this.selectedId() ? error.message : null;
  });
  private readonly params = computed(() => ({
    hours: this.hours(), sort: this.sort(), limit: 20,
    ...(this.forest() && { class: this.forest()! }),
    ...(this.unit() && { unitPath: this.unit()! }),
    ...(this.publicEventsFilter() && { publicEvents: this.publicEventsFilter() }),
    ...(this.cursor() && { cursor: this.cursor()! })
  }));
  protected readonly tableKey = computed(() => this.listKey() + '/table');
  protected readonly listKey = computed(() => this.incidentsUrl() + '?' + JSON.stringify(this.params()));
  protected readonly scope = computed(() => [
    filterPeriodLabel(Number(this.hours())), this.forest() && classes[this.forest()!]
  ].filter(Boolean).join(' · '));

  protected readonly format = workspaceFormat;
  protected readonly nowDate = computed(() => new Date(this.now()));
  protected readonly classes = classes;
  protected readonly date = (seconds: number) => new Date(seconds * 1000);
  protected readonly activity = (row: IncidentRow) => new Date(row.activity_at);
  protected readonly places = (row: IncidentRow) => [...row.beat_names, ...row.division_names].join(' · ') || translate('Unknown place');
  protected readonly rowKey = (row: IncidentRow) => row.id;

  private readonly placeCell = viewChild<TemplateRef<{ $implicit: IncidentRow }>>('placeCell');
  private readonly statusCell = viewChild<TemplateRef<{ $implicit: IncidentRow }>>('statusCell');
  private readonly activityCell = viewChild<TemplateRef<{ $implicit: IncidentRow }>>('activityCell');
  protected readonly columns = computed<readonly TableColumn<IncidentRow>[]>(() => [
    { id: 'place', label: translate('Place'), rowHeading: true, value: this.places, cell: this.placeCell() },
    { id: 'status', label: translate('Status'), value: row => row.step_label, cell: this.statusCell() },
    { id: 'activity', label: translate('Latest activity'), sortable: true,
      value: row => this.format.dateTime(this.activity(row)), cell: this.activityCell() },
    { id: 'id', format: 'telemetry', label: translate('Incident ID'), value: row => '#' + row.id },
    { id: 'members', format: 'number', label: translate('Member cases'), value: row => this.format.number(row.alert_count) },
    { id: 'age', label: translate('Age since first seen'), value: row => this.format.age(this.date(row.first_observed_at), this.nowDate()) }
  ]);

  private readonly result = signal<{ key: string; page: TablePage<IncidentRow>; total: number; observedAt: Date } | null>(null);
  protected readonly page = computed<TablePage<IncidentRow>>(() => this.result()?.page ?? {
    rows: [], nextCursor: null, position: { cursor: null, previousCursors: [] }
  });
  protected readonly total = computed(() => this.result()?.total ?? null);
  protected readonly listState = signal<DataState>({ kind: 'loading', heading: 'Loading incidents' });
  protected readonly detailState = signal<DataState>({ kind: 'loading', heading: 'Loading incident' });
  protected readonly memberState = signal<DataState>({ kind: 'loading', heading: 'Loading member cases' });
  private readonly detail = signal<{ url: string; row: IncidentRow } | null>(null);
  protected readonly incident = computed(() => {
    const detail = this.detail();
    return detail?.url === this.incidentsUrl() && detail.row.id === this.selectedId() ? detail.row : null;
  });
  protected readonly members = signal<readonly AlertRow[]>([]);
  protected readonly member = computed(() => this.members().find(row => row.id === this.memberId()));
  protected readonly listRetry = signal(0);
  protected readonly detailRetry = signal(0);
  protected readonly memberRetry = signal(0);
  private readonly list = viewChild<ElementRef<HTMLElement>>('list');
  private readonly heading = viewChild<ElementRef<HTMLElement>>('listSummary');
  private readonly panel = viewChild(SidePanel);
  private origin: { id: string; endpoint: string } | null = null;

  constructor() {
    effect(cleanup => {
      const params = this.params();
      const key = this.listKey();
      this.listRetry();
      this.now();
      const prior = untracked(this.result);
      const sameList = prior?.key === key;
      const observed = sameList && prior.page.rows.length ? prior.observedAt : null;
      if (!sameList || observed) this.listState.set(observed ? {
        kind: 'stale', heading: 'Refreshing incidents',
        observedAt: { dateTime: observed.toISOString(), label: untracked(() => this.format.dateTime(observed)) }
      } : { kind: 'loading', heading: 'Loading incidents' });
      if (!sameList) this.result.set(null);

      const cursor = this.cursor();
      const saved = this.routeState();
      const previousCursors = cursor
        ? (saved.incidentCursor === cursor ? saved.incidentPrevious ?? [null] : [null])
        : [];
      const position: TablePosition = {
        cursor, previousCursors, sort: { columnId: 'activity', direction: this.sort() === 'activity-asc' ? 'ascending' : 'descending' }
      };
      const request = this.http.get<Page<IncidentRow>>(this.incidentsUrl(), { params }).subscribe({
        next: data => {
          this.result.set({ key, total: data.total, observedAt: this.nowDate(),
            page: { rows: data.items, nextCursor: data.nextCursor ?? null, position } });
          this.listState.set(data.items.length ? { kind: 'ready' } : {
            kind: 'empty', heading: cursor ? translate('No incidents on this page') : translate('No incidents'),
            detail: cursor ? translate('Return to the first page to see the latest results.') : translate('Try a wider time window or change the filters.')
          });
        },
        error: error => this.listState.set(this.failure(error, translate('Could not load incidents'), !!observed))
      });
      cleanup(() => request.unsubscribe());
    });

    effect(cleanup => {
      const id = this.selectedId();
      const url = this.incidentsUrl();
      if (!id) {
        this.detail.set(null);
        return;
      }
      this.detailRetry();
      this.now();
      if (!untracked(this.incident)) this.detailState.set({ kind: 'loading', heading: 'Loading incident' });
      const request = this.http.get<IncidentRow>(url + '/' + id).subscribe({
        next: row => { this.detail.set({ url, row }); this.detailState.set({ kind: 'ready' }); },
        error: error => { this.detail.set(null); this.detailState.set(this.failure(error, translate('Could not load incident'))); }
      });
      cleanup(() => request.unsubscribe());
    });

    effect(cleanup => {
      const incident = this.incident();
      const endpoint = this.endpoint();
      if (!incident) {
        this.members.set([]);
        return;
      }
      this.memberRetry();
      if (!untracked(this.members).length) this.memberState.set({ kind: 'loading', heading: 'Loading member cases' });
      const page = (cursor: string) => this.http.get<Page<AlertRow>>(endpoint + '/alerts', {
        params: { incident: incident.id, limit: 200, includePossibleFires: true, ...(cursor && { cursor }) }
      });
      const request = page('').pipe(
        expand(data => data.nextCursor ? page(data.nextCursor) : EMPTY),
        reduce((rows, data) => rows.concat(data.items), [] as AlertRow[])
      ).subscribe({
        next: rows => {
          this.members.set(rows);
          this.memberState.set(rows.length ? { kind: 'ready' } : { kind: 'empty', heading: translate('No member cases') });
        },
        error: error => { this.members.set([]); this.memberState.set(this.failure(error, translate('Could not load member cases'))); }
      });
      cleanup(() => request.unsubscribe());
    });

    afterRenderEffect(() => {
      const panel = this.panel();
      const id = this.selectedId();
      const endpoint = this.endpoint();
      if (!panel) return;
      if (id) {
        const start = this.routeState().incidentOrigin ?? id;
        this.origin = { id: start, endpoint };
        panel.show(() => this.findRow(), this.heading()?.nativeElement);
      } else {
        untracked(() => panel.close());
      }
    });
  }

  protected open(id: string): void {
    this.navigation.update({ incident: id, member: null }, {
      state: { ...this.routeState(), incidentOrigin: this.selectedId() ? this.origin?.id : id }
    });
  }

  protected closed(): void {
    if (this.selectedId()) {
      this.navigation.update({ incident: null, member: null }, { state: this.routeState() });
    }
  }

  protected selectMember(id: string): void {
    this.navigation.update({ member: this.memberId() === id ? null : id }, { state: this.routeState() });
  }

  protected firstPage(): void {
    this.changePage({ cursor: null, previousCursors: [], sort: this.page().position.sort });
  }

  protected changePage(position: TablePosition): void {
    this.navigation.update({
      cursor: position.cursor, sort: position.sort?.direction === 'ascending' ? 'activity-asc' : 'activity-desc',
      incident: null, member: null
    }, {
      state: { incidentCursor: position.cursor, incidentPrevious: position.previousCursors }
    });
  }

  protected filterPublicEvents(value: string): void {
    this.navigation.update({ publicEvents: value || null, cursor: null, incident: null, member: null });
  }

  protected reviewPublicEvent(row: IncidentRow, event: IncidentPublicEvent, decision: 'confirmed' | 'rejected'): void {
    if (!row.can_review_public_events || this.reviewingPublicEvent()) return;
    const url = this.incidentsUrl() + '/' + row.id;
    this.reviewError.set(null);
    this.reviewingPublicEvent.set(true);
    this.http.put<void>(url + '/public-events/' + encodeURIComponent(event.id), { decision }).pipe(
      takeUntilDestroyed(this.destroyRef), finalize(() => this.reviewingPublicEvent.set(false))
    ).subscribe({
      next: () => {
        this.retryList();
        this.retryDetail();
      },
      error: (error: HttpErrorResponse) => {
        if (error.status === 401) this.auth.sessionEnded();
        this.reviewError.set({ url, message: translate('Could not save the Fire Map link.') });
        if (error.status === 409) this.retryDetail();
      }
    });
  }

  protected savePublicOutcome(row: IncidentRow, event: IncidentPublicEvent, outcome: PublicOutcome | null): void {
    if (!row.public_outcome_sharing || !row.can_review_public_events || this.reviewingPublicEvent()) return;
    const url = this.incidentsUrl() + '/' + row.id;
    const endpoint = url + '/public-events/' + encodeURIComponent(event.id) + '/outcome';
    if (outcome && outcome.outcome !== 'vegetation_fire' && outcome.outcome !== 'agricultural_or_controlled') {
      delete outcome.area_class;
    }
    this.reviewError.set(null);
    this.reviewingPublicEvent.set(true);
    const request = outcome ? this.http.put<void>(endpoint, outcome) : this.http.delete<void>(endpoint);
    request.pipe(
      takeUntilDestroyed(this.destroyRef), finalize(() => this.reviewingPublicEvent.set(false))
    ).subscribe({
      next: () => this.retryDetail(),
      error: (error: HttpErrorResponse) => {
        if (error.status === 401) this.auth.sessionEnded();
        this.reviewError.set({ url, message: translate('Could not update the public ground outcome.') });
      }
    });
  }

  protected retryList(): void { this.listRetry.update(n => n + 1); }
  protected retryDetail(): void { this.detailRetry.update(n => n + 1); }
  protected retryMembers(): void { this.memberRetry.update(n => n + 1); }

  protected intakeSaved(id: string): void {
    this.changed();
    if (id !== this.selectedId()) this.open(id);
  }

  protected changed(): void {
    this.memberRetry.update(n => n + 1);
    this.listRetry.update(n => n + 1);
    this.detailRetry.update(n => n + 1);
  }

  private routeState() {
    return (this.location.getState() ?? {}) as {
      incidentCursor?: string; incidentPrevious?: readonly (string | null)[]; incidentOrigin?: string
    };
  }

  private findRow(): HTMLElement | null {
    const origin = this.origin;
    if (!origin || origin.endpoint !== this.endpoint()) return null;
    return this.list()?.nativeElement.querySelector<HTMLElement>(`[data-incident-id="${origin.id}"]`) ?? null;
  }

  private failure(error: HttpErrorResponse, heading: string, keepContent = false): DataState {
    if (error.status === 401) this.auth.sessionEnded();
    if (error.status === 403 || error.status === 404) return { kind: 'forbidden', heading: translate('Access is unavailable') };
    return { kind: 'error', heading, keepContent };
  }
}
