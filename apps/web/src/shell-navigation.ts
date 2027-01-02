import { Injectable, computed, inject } from '@angular/core';
import { NavigationEnd, Router, type NavigationBehaviorOptions, type Params } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { filter, map } from 'rxjs';
import { classes } from './detection-classes';
import { WorkspaceService } from './workspace';
import { isBucket, readWindow } from './work/work';

export const destinations = [
  { path: '/map', name: 'Map', section: 'Map' },
  { path: '/cases', name: 'Cases', section: 'Cases' },
  { path: '/cases/incidents', name: 'Incidents', section: 'Cases' },
  { path: '/cases/official', name: 'Official message', section: 'Cases', grant: 'review' },
  { path: '/returns/daily', name: 'Daily', section: 'Returns' },
  { path: '/returns/field', name: 'Field reports', section: 'Returns' },
  { path: '/returns/situation', name: 'Situation', section: 'Returns' },
  { path: '/returns/state', name: 'State', section: 'Returns', grant: 'layers' },
  { path: '/preparation', name: 'Preparation', section: 'Preparation' },
  { path: '/dashboard', name: 'Dashboard', section: 'Dashboard' },
  { path: '/national', name: 'States', section: 'States', national: true },
  { path: '/national/returns', name: 'Returns', section: 'National returns', national: true },
  { path: '/settings/setup', name: 'Setup', section: 'Settings', grant: 'layers' },
  { path: '/settings/units', name: 'Units', section: 'Settings', grant: 'layers' },
  { path: '/settings/people', name: 'People', section: 'Settings', grant: 'layers' },
  { path: '/settings/layers', name: 'Layers', section: 'Settings', grant: 'layers' },
  { path: '/settings/forms', name: 'Forms', section: 'Settings', grant: 'forms' },
  { path: '/settings/duty', name: 'Duty list', section: 'Settings', grant: 'layers' },
  { path: '/settings/incident-response', name: 'Response times', section: 'Settings', grant: 'layers' },
  { path: '/settings/gis', name: 'GIS link', section: 'Settings' },
  { path: '/settings/devices', name: 'Field phones', section: 'Settings' }
] as const;

/** The pages in the top menu, in order. Phones show the tab pages at the bottom and the rest in the menu. */
export const sections = [
  { name: 'Map', label: 'Map', icon: 'map', top: true, tab: true },
  { name: 'Cases', label: 'Cases', icon: 'list', top: true, tab: true },
  { name: 'Returns', label: 'Returns', icon: 'file-text', top: true, tab: true },
  { name: 'Preparation', label: 'Preparation', icon: 'shield', top: true, tab: false },
  { name: 'Dashboard', label: 'Dashboard', icon: 'layout-dashboard', top: true, tab: true },
  { name: 'States', label: 'States', icon: 'map', top: true, tab: true },
  { name: 'National returns', label: 'Returns', icon: 'file-text', top: true, tab: true },
  { name: 'Settings', label: 'Settings', icon: 'settings', top: false, tab: false }
] as const;

/** Links from before the five-page menu. Each keeps its query. */
export const movedPaths: Readonly<Record<string, DestinationPath>> = {
  'monitor/map': '/map',
  'monitor/alerts': '/cases',
  'monitor/incidents': '/cases/incidents',
  'reports/field': '/returns/field',
  'reports/daily': '/returns/daily',
  'reports/situation': '/returns/situation',
  'reports/state': '/returns/state',
  'reports/operations': '/preparation'
};

/** National views by role: States follow large incidents and help asked; Returns list what states reported. */
export const nationalViews = [
  { id: 'ministry', label: 'National forest ministry', roles: ['national_ministry'], page: '/national/returns' },
  { id: 'survey', label: 'Forest Survey of India', roles: ['national_survey'], page: '/national/returns' },
  { id: 'submissions', label: 'State submissions', roles: ['national_nodal'], page: '/national/returns' },
  { id: 'public', label: 'Public aggregates', roles: ['national_public'], page: '/national/returns' },
  { id: 'incidents', label: 'Major incidents and assistance', roles: ['national_disaster', 'national_nodal'], page: '/national' }
] as const;

export type Destination = typeof destinations[number];
export type DestinationPath = Destination['path'];
export type Section = typeof sections[number];

export function destinationAt(path: string): Destination | undefined {
  return destinations.find(item => item.path === path);
}

export function allowsDestination(workspace: WorkspaceService, destination: Destination): boolean {
  const current = workspace.current();
  if (!current) return false;
  if ((current.kind === 'national') !== ('national' in destination)) return false;
  if ('national' in destination) {
    const roles = workspace.roles().map(item => item.role);
    return nationalViews.some(view => view.page === destination.path && view.roles.some(role => roles.includes(role)));
  }
  if (!('grant' in destination)) return true;
  return { layers: workspace.canManageLayers, forms: workspace.canDesignForms, review: workspace.canReviewCases }[destination.grant]();
}

/** Field staff and range officers start on My work on a phone; on a computer everyone starts on the map. */
export function homePath(workspace: WorkspaceService, phone = false): DestinationPath {
  if (workspace.current()?.kind === 'national') {
    return allowsDestination(workspace, destinationAt('/national')!) ? '/national' : '/national/returns';
  }
  if (workspace.setupPending()) return '/settings/setup';
  const roles = workspace.roles();
  if (phone && roles.length && roles.every(role => role.role === 'field_staff' || role.role === 'range_officer')) return '/dashboard';
  return '/map';
}

export function recordId(value: string | null): string {
  return value && /^[1-9][0-9]{0,18}$/.test(value) ? value : '';
}

export function submissionId(value: string | null): string {
  return value && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value) ? value : '';
}

export function allowedParams(path: string, input: Params, workspace: WorkspaceService): Params {
  const params: Params = {};
  const validCursor = /^[0-9T:.Z+\-,a-f]{1,128}$/;
  const current = workspace.current();
  if (current) params['workspace'] = current.slug;
  if (path.startsWith('/national')) {
    if (['ministry', 'survey', 'incidents', 'submissions', 'public'].includes(input['view'])) params['view'] = input['view'];
    return params;
  }
  const { unitPath, hours, alert, detection, incident, report, class: forest, cursor, decision, form, view } = input;
  if (typeof unitPath === 'string' && workspace.allowsScope(unitPath)) params['unitPath'] = unitPath;
  if (typeof hours === 'string' && /^\d{1,3}$/.test(hours) && +hours >= 1 && +hours <= 720) params['hours'] = String(+hours);
  if (typeof forest === 'string' && Object.hasOwn(classes, forest)) params['class'] = forest;
  if (['/map', '/cases', '/cases/incidents', '/returns/field'].includes(path)) {
    if (typeof cursor === 'string' && validCursor.test(cursor)) params['cursor'] = cursor;
  }
  if (path === '/map' || path === '/cases') {
    if (isBucket(input['work'] ?? null)) params['work'] = input['work'];
    if (input['large'] === '1') params['large'] = '1';
    const trail = input['alertTrail'];
    if (params['cursor'] && typeof trail === 'string') {
      const [first, ...earlier] = trail.split('|');
      if (first === '-' && earlier.every(value => validCursor.test(value) && value !== '-')) params['alertTrail'] = trail;
    }
  }
  if (path === '/cases' && input['sort'] === 'newest') params['sort'] = 'newest';
  if (path === '/map') {
    if (typeof input['window'] === 'string' && readWindow(input['window']) === input['window'] && input['window'] !== '24h') params['window'] = input['window'];
    if (input['land'] === 'all') params['land'] = 'all';
    if (input['steady'] === '0') params['steady'] = '0';
    if (typeof alert === 'string' && recordId(alert)) params['alert'] = alert;
    if (!params['alert'] && typeof detection === 'string' && recordId(detection)) params['detection'] = detection;
  }
  if ((path === '/cases/incidents' || path === '/map') && typeof incident === 'string' && recordId(incident)) params['incident'] = incident;
  if (path === '/cases/incidents') {
    if (input['publicEvents'] === 'linked' || input['publicEvents'] === 'unlinked') params['publicEvents'] = input['publicEvents'];
    if (params['incident'] && typeof input['member'] === 'string' && recordId(input['member'])) params['member'] = input['member'];
    if (input['sort'] === 'activity-asc' || input['sort'] === 'activity-desc') params['sort'] = input['sort'];
  }
  if (path === '/returns/field') {
    const { reportSort, reportPages, reportColumns } = input;
    if (reportSort === 'oldest') params['reportSort'] = reportSort;
    if (params['cursor'] && typeof reportPages === 'string' &&
        reportPages.split('|').every((page, index) => index === 0 ? page === '' : /^[0-9T:.Z+\-,a-f]{1,128}$/.test(page))) {
      params['reportPages'] = reportPages;
    }
    if (typeof reportColumns === 'string' &&
        reportColumns.split(',').every(column => ['status', 'sender', 'received', 'alert'].includes(column))) {
      params['reportColumns'] = reportColumns;
    }
    if (typeof report === 'string' && submissionId(report)) params['report'] = report;
    if (decision === 'all' || decision === 'pending' || decision === 'approved' || decision === 'returned') params['decision'] = decision;
    if (typeof form === 'string' && /^[\w-]{1,128}$/.test(form)) params['form'] = form;
  }
  if (path === '/preparation') {
    const { operation, operationCase } = input;
    if (typeof operation === 'string' && submissionId(operation)) params['operation'] = operation;
    if (typeof operationCase === 'string' && recordId(operationCase)) params['operationCase'] = operationCase;
  }
  if (path === '/returns/daily') {
    if (typeof input['day'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input['day'])) params['day'] = input['day'];
    if (typeof input['unit'] === 'string' && /^[\w.]{1,2000}$/.test(input['unit'])) params['unit'] = input['unit'];
  }
  if (path === '/returns/situation') {
    for (const key of ['from', 'to']) {
      if (typeof input[key] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input[key])) params[key] = input[key];
    }
    if (['day', 'range', 'hours'].includes(input['period'])) params['period'] = input['period'];
    if (typeof input['hierarchy'] === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(input['hierarchy']) && params['unitPath']) {
      params['hierarchy'] = input['hierarchy'];
    }
    const hours = input['reportHours'];
    if (typeof hours === 'string' && /^\d{1,3}$/.test(hours) && +hours >= 1 && +hours <= 720) params['reportHours'] = String(+hours);
    if (input['show'] === '1') params['show'] = '1';
  }
  if (path === '/dashboard' && view === 'feed-health' && workspace.canManageLayers()) params['view'] = view;
  return params;
}

@Injectable()
export class ShellNavigation {
  private readonly router = inject(Router);
  private readonly workspace = inject(WorkspaceService);
  readonly url = toSignal(this.router.events.pipe(
    filter(event => event instanceof NavigationEnd),
    map(event => event.urlAfterRedirects)
  ), { initialValue: this.router.url });
  private readonly tree = computed(() => this.router.parseUrl(this.url()));
  readonly path = computed(() => this.url().split('?')[0]);
  readonly query = computed(() => this.tree().queryParamMap);
  readonly destination = computed(() => destinationAt(this.path()));
  readonly authorized = computed(() => destinations.filter(item => allowsDestination(this.workspace, item)));

  readonly section = computed(() => {
    const destination = this.destination();
    return destination && sections.find(item => item.name === destination.section);
  });
  /** The top menu: each section opens its first page this role may use. */
  readonly menu = computed(() => {
    const authorized = this.authorized();
    return sections.flatMap(section => {
      const first = authorized.find(item => item.section === section.name);
      return first ? [{ ...section, path: first.path }] : [];
    });
  });
  /** The tabs or section list inside the current section. */
  readonly siblings = computed(() => {
    const section = this.destination()?.section;
    return section ? this.authorized().filter(item => item.section === section) : [];
  });

  href(path: DestinationPath, extra: Params = {}) {
    const query = this.tree().queryParams;
    const shared = { workspace: query['workspace'], unitPath: query['unitPath'], hours: query['hours'], class: query['class'], window: query['window'], large: query['large'] };
    const destination = path === this.path() ? query : shared;
    return this.router.createUrlTree([path], { queryParams: { ...destination, ...extra } });
  }

  go(path: DestinationPath, extra: Params = {}, replaceUrl = false): void {
    void this.router.navigateByUrl(this.href(path, extra), { replaceUrl });
  }

  update(changes: Params, options: Pick<NavigationBehaviorOptions, 'state' | 'replaceUrl'> = {}): void {
    void this.router.navigate([], { queryParams: changes, queryParamsHandling: 'merge', ...options });
  }

  monitor(): void {
    this.go('/map');
  }
}
