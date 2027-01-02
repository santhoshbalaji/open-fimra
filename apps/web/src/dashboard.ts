import { MeteosatAttribution } from './meteosat-attribution';
import { translate } from './language';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, ElementRef, computed, effect, inject, input, signal, viewChild } from '@angular/core';
import { Router } from '@angular/router';
import { EMPTY, Subject, catchError, forkJoin, map, merge, of, switchMap, timer } from 'rxjs';
import { HlmCardImports } from '@spartan-ng/helm/card';
import { HlmTableImports } from '@spartan-ng/helm/table';
import { MyWork } from './work/my-work';
import { alertGroupLabels, queueLabels, stepLabel } from './cases';
import { AuthService } from './auth';
import { ClassChart } from './class-chart';
import { WEB_CONFIG } from './config';
import { DailyCoverageLink } from './daily-return';
import { DashboardFilters, ScopeFilters, filterPeriodLabel, setScopeFilters } from './dashboard-filters';
import { detectionCatalog, detectionSeries } from './dashboard.series';
import { classes, sourceLabel } from './detections';
import { FilterFields } from './filter-fields';
import { decisionLabels } from './forms/form-api';
import { ShellNavigation } from './shell-navigation';
import { workspaceFormat } from './workspace-format';
import { WorkspaceService } from './workspace';
import { FilterBar, FilterControls } from './ui/filter-bar';
import { PageHeader } from './ui/page-header';
import { StatTile } from './ui/stat-tile';
import { DataState, StateRegion } from './ui/state-region';
import { StatusBadge } from './ui/status-badge';

const feedLabels = { healthy: 'Healthy', delayed: 'Delayed', quiet: 'Quiet', failing: 'Failing' };

interface LatencyStats {
  count: number;
  p50Seconds: number | null;
  p95Seconds: number | null;
  maxSeconds: number | null;
}

interface FeedLatency {
  satellite: string;
  windowHours: number;
  firstSeen: LatencyStats;
  matched: LatencyStats;
}

interface Feed {
  source: string;
  product: string;
  status: keyof typeof feedLabels;
  lastSuccessAt: string | null;
  latestObservationAt: string | null;
  latency?: FeedLatency[];
  scans?: { latestValidAt: string | null; missingLast24h: number; publication: { p50Seconds: number | null } };
}

interface Summary {
  detections: Record<string, number>;
  today: Record<string, number>;
  queues: Partial<Record<keyof typeof queueLabels, number>>;
  steps: Record<string, number>;
  active: number;
  overdue: number;
  backlogOverdue?: number;
  pendingReports: number;
  responseSeconds: Record<string, { median: number | null; p90: number | null }>;
  feedHealth: Feed[] | null;
  feedHealthUnavailable?: boolean;
  feedLatencyUnavailable?: boolean;
}

const alertTiles = [
  { key: 'active', group: 'active' },
  { key: 'overdue', group: 'overdue' },
  { key: 'pendingReports', group: 'pending_reports' }
] as const;
const awaitingReview = 'pending';
const outcomeSteps = ['controlled', 'extinguished'];
const milestones = [
  { key: 'acknowledged', label: 'Acknowledged' },
  { key: 'reached_site', label: 'Reached site' },
  { key: 'controlled', label: 'Controlled' }
];

@Component({
  selector: 'fimra-dashboard',
  imports: [MyWork, MeteosatAttribution, ClassChart, DailyCoverageLink, FilterBar, FilterControls, FilterFields, HlmCardImports, HlmTableImports, PageHeader, StateRegion, StatTile, StatusBadge],
  templateUrl: './dashboard.html'
})
export class Dashboard {
  protected readonly msg = translate;
  readonly focusFeedHealth = input(false);
  private readonly navigation = inject(ShellNavigation, { optional: true });
  private readonly router = inject(Router);
  private readonly feedHeading = viewChild<ElementRef<HTMLElement>>('feedHeading');
  private readonly workspace = inject(WorkspaceService);
  private readonly auth = inject(AuthService);
  private readonly http = inject(HttpClient);
  private readonly base = inject(WEB_CONFIG).apiBaseUrl.replace(/\/$/, '');
  private readonly reload = new Subject<void>();
  private readonly snapshot = signal<{ data: Summary; awaitingReview: number | null; updated: Date } | null>(null);

  readonly filters = inject(DashboardFilters);
  /** Field staff and range officers see their own work here. */
  readonly myWork = computed(() => {
    const roles = this.workspace.roles();
    return roles.length > 0 && roles.every(role => role.role === 'field_staff' || role.role === 'range_officer');
  });
  readonly canManageFeeds = this.workspace.canManageLayers;
  readonly workspaceName = computed(() => this.workspace.current()?.name);
  readonly summary = computed(() => this.snapshot()?.data);
  readonly awaitingReviewCount = computed(() => this.snapshot()?.awaitingReview ?? null);
  readonly lastUpdate = computed(() => this.snapshot()?.updated);
  readonly state = signal<DataState>({ kind: 'loading', heading: 'Loading dashboard' });
  readonly sourceLabel = sourceLabel;
  readonly queueKeys = Object.keys(queueLabels) as (keyof typeof queueLabels)[];
  readonly queueLabels = queueLabels;
  readonly feedLabels = feedLabels;
  readonly alertTiles = alertTiles;
  readonly alertGroupLabels = alertGroupLabels;
  readonly awaitingReviewLabel = decisionLabels[awaitingReview];
  readonly outcomeSteps = outcomeSteps;
  readonly milestones = milestones;
  readonly stepLabel = stepLabel;
  readonly format = workspaceFormat;

  private readonly scopeFilters = inject(ScopeFilters);
  readonly period = computed(() => filterPeriodLabel(this.filters.hours()));
  readonly jurisdiction = computed(() => {
    const name = this.workspace.current()?.name;
    const grants = this.workspace.jurisdictions().map(([, label]) => label);
    const scope = [name, ...grants.filter(label => label !== name)].filter(Boolean).join(' · ') || translate('Your assigned area');
    if (!this.filters.unitPath()) return scope;
    return [name, this.scopeFilters.unitLabel()].filter(Boolean).join(' · ');
  });
  readonly forestScope = computed(() => {
    const forest = this.filters.forestClass();
    return forest ? classes[forest] : translate('All tree cover classes');
  });
  readonly scope = computed(() => [this.jurisdiction(), this.forestScope(), this.period()].join(' · '));

  readonly activeFilters = this.scopeFilters.active;

  private readonly catalog = computed(() => detectionCatalog(this.summary()?.detections ?? {}, this.summary()?.today ?? {}));
  readonly chartRows = computed(() => detectionSeries(this.summary()?.detections ?? {}, this.filters.forestClass(), this.catalog()));
  readonly detectionRows = computed(() => {
    const data = this.summary();
    const selected = this.filters.forestClass();
    return Object.entries(this.catalog()).filter(([id]) => !selected || id === selected)
      .map(([id, label]) => ({ id, label, count: data?.detections[id] ?? 0, today: data?.today[id] ?? 0 }));
  });
  readonly detectionTotal = computed(() => this.detectionRows().reduce((total, row) => total + row.count, 0));
  readonly todayTotal = computed(() => this.detectionRows().reduce((total, row) => total + row.today, 0));
  readonly otherSteps = computed(() => Object.keys(this.summary()?.steps ?? {})
    .filter(step => !outcomeSteps.includes(step)).sort());
  readonly feedState = computed<DataState>(() => {
    const data = this.summary();
    if (data?.feedHealthUnavailable) {
      return { kind: 'error', heading: translate('Feed health could not load'), detail: translate('Detection counts are still available.') };
    }
    if (!data?.feedHealth?.length) {
      return { kind: 'empty', heading: translate('No feed data'), detail: translate('No live feeds have polled yet.') };
    }
    return { kind: 'ready' };
  });
  readonly coverage = computed(() => {
    const data = this.summary();
    if (!data) return '';
    if (!this.canManageFeeds()) return '';
    if (data.feedHealthUnavailable) return translate('Feed health could not load. This window may have missing observations.');
    const feeds = data.feedHealth;
    if (!feeds) return '';
    if (!feeds.length) return translate('No live feeds have polled yet. This window may have missing observations.');
    if (feeds.some(feed => feed.status !== 'healthy' || !feed.latestObservationAt || !feed.lastSuccessAt)) {
      return translate('Some feeds are late, quiet, or missing data. This window may have missing observations.');
    }
    return this.detectionTotal() === 0 ? translate('All monitored feeds are currently reporting.') : '';
  });

  constructor() {
    effect(() => {
      if (this.focusFeedHealth() || this.navigation?.query().get('view') === 'feed-health') this.feedHeading()?.nativeElement.focus();
    });
    effect(onCleanup => {
      const workspace = this.workspace.current();
      const params = this.filters.params();
      this.snapshot.set(null);
      this.state.set({ kind: 'loading', heading: 'Loading dashboard' });
      if (!workspace || this.myWork()) return;

      const url = this.base + '/api/v1/workspaces/' + encodeURIComponent(workspace.slug);
      const request = merge(timer(0, 60_000), this.reload).pipe(switchMap(() =>
        forkJoin({
          data: this.http.get<Summary>(url + '/summary', { params }),
          awaitingReview: this.http.get<{ counts: { pending?: number } }>(url + '/submissions', {
            params: { ...params, decision: awaitingReview, limit: 1 }
          }).pipe(
            map(page => page.counts.pending ?? 0),
            catchError((error: HttpErrorResponse) => {
              if (error.status === 401) this.auth.sessionEnded();
              return of(null);
            })
          )
        }).pipe(catchError((error: HttpErrorResponse) => {
          if (error.status === 401) this.auth.sessionEnded();
          if (error.status === 403) {
            this.snapshot.set(null);
            this.state.set({ kind: 'forbidden', heading: translate('You do not have access to this dashboard') });
            this.workspace.deny();
          } else {
            this.state.set({ kind: 'error', heading: translate('Dashboard could not refresh'),
              keepContent: !!this.snapshot(), detail: this.snapshot() ? translate('Showing the last successful update.') : undefined });
          }
          return EMPTY;
        }))
      )).subscribe(result => {
        this.snapshot.set({ ...result, updated: new Date() });
        this.state.set({ kind: 'ready' });
      });
      onCleanup(() => request.unsubscribe());
    });
  }

  retry(): void {
    this.reload.next();
  }

  clearFilters(key?: string): void {
    setScopeFilters(this.filters, this.navigation, key ? { [key]: null } : { hours: null, class: null, unitPath: null });
  }

  /** Cases opens on the work list nearest to the number. */
  alertRoute(extra: { queue?: string; group?: string; status?: string }) {
    const work = extra.group === 'overdue' ? 'due_now' : extra.group === 'pending_reports' ? 'waiting_report'
      : extra.queue && extra.queue !== 'unit' ? 'needs_unit' : null;
    return this.router.createUrlTree(['/cases'], {
      queryParams: { workspace: this.workspace.current()?.slug, unitPath: this.filters.unitPath() || null, work }
    });
  }

  fieldReportRoute() {
    return this.router.createUrlTree(['/returns/field'], {
      queryParams: { workspace: this.workspace.current()?.slug, ...this.filters.params(), decision: awaitingReview }
    });
  }

  latencyWindow(hours: number): string {
    return hours === 168 ? translate('Last 7 days') : translate('Last {0} hours', [this.format.number(hours)]);
  }

  latencySummary(stats: LatencyStats): string {
    const count = this.format.plural(stats.count) === 'one' ? translate('{0} detection', [this.format.number(stats.count)])
      : translate('{0} detections', [this.format.number(stats.count)]);
    return translate('typically {0} after observation, 95% within {1}, longest {2} ({3}).', [
      this.duration(stats.p50Seconds), this.duration(stats.p95Seconds), this.duration(stats.maxSeconds), count
    ]);
  }

  feedDate(timestamp: string): string {
    return this.format.dateTime(new Date(timestamp));
  }

  duration(seconds: number | null | undefined): string {
    return seconds == null ? translate('No data') : this.format.duration(seconds);
  }
}
