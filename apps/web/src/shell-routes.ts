import { translate } from './language';
import { Component, Injectable, computed, effect, inject, signal } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { Title } from '@angular/platform-browser';
import { RedirectCommand, Router, TitleStrategy, type CanActivateFn, type Route, type RouterStateSnapshot, type Routes } from '@angular/router';
import { filter, map, take } from 'rxjs';
import { AuthService } from './auth';
import { allowedParams, allowsDestination, destinationAt, destinations, homePath, movedPaths, recordId, submissionId, type DestinationPath } from './shell-navigation';
import { WorkspaceService } from './workspace';
import { phoneViewport } from './shell-layout';
import { DOCUMENT } from '@angular/common';

@Component({ template: '' })
class Landing {}

@Injectable()
export class ShellTitleStrategy extends TitleStrategy {
  private readonly title = inject(Title);
  private readonly workspace = inject(WorkspaceService);

  private readonly current = signal<RouterStateSnapshot | null>(null);
  private readonly translatedTitle = computed(() => {
    const state = this.current();
    return state ? this.pageTitle(state) : translate('Sign in') + ' · Open FIMRA';
  });

  constructor() {
    super();
    effect(() => this.title.setTitle(this.translatedTitle()));
  }

  override updateTitle(state: RouterStateSnapshot): void {
    this.current.set(state);
    this.title.setTitle(this.translatedTitle());
  }

  private pageTitle(state: RouterStateSnapshot): string {
    const page = this.buildTitle(state);
    const params = state.root.queryParamMap;
    const alert = recordId(params.get('alert'));
    const detection = recordId(params.get('detection'));
    const incident = recordId(params.get('incident'));
    const report = submissionId(params.get('report'));
    const member = recordId(params.get('member'));
    const selection = alert || member ? translate('Case #{0}', [alert || member]) :
      detection ? translate('Detection #{0}', [detection]) : incident ? translate('Incident #{0}', [incident]) : report ? translate('Report {0}', [report]) : '';
    const landing = this.workspace.failed() ? translate('Workspace unavailable') :
      this.workspace.bootstrapAvailable() ? translate('First-run setup') : translate('Restricted access');
    const record = page && page !== 'Restricted access' ? selection : '';
    return [translate(page ?? landing), record, 'Open FIMRA'].filter(Boolean).join(' · ');
  }
}

export const shellGuard: CanActivateFn = (route, state) => {
  const auth = inject(AuthService);
  const workspace = inject(WorkspaceService);
  const router = inject(Router);
  const browser = inject(DOCUMENT).defaultView;
  const input = route.queryParams;
  const path = state.url.split('?')[0];
  const redirect = (target: string, queryParams = {}) =>
    new RedirectCommand(router.createUrlTree([target], { queryParams }));

  if (!auth.user()) return route.data['landing'] === true;
  return toObservable(workspace.profileReady).pipe(
    filter(Boolean),
    take(1),
    map(() => {
      if (workspace.failed()) return route.data['landing'] === true;
      if (typeof input['workspace'] === 'string' && workspace.current() && !workspace.select(input['workspace'])) {
        return redirect('/restricted');
      }
      if (!workspace.current()) return route.data['landing'] === true || redirect('/');
      if (path === '/restricted') return true;
      let target: DestinationPath;
      const section = route.data['section'];
      if (route.data['landing']) {
        target = recordId(route.queryParamMap.get('alert')) ? '/map' :
          input['view'] === 'feed-health' ? '/dashboard' : homePath(workspace, phoneViewport(browser));
      } else if (section) {
        const first = destinations.find(item => item.section === section && allowsDestination(workspace, item));
        if (!first) return redirect('/restricted');
        target = first.path;
      } else {
        // A case opens on the map, also from an old Cases link.
        target = path === '/cases' && recordId(route.queryParamMap.get('alert')) ? '/map' : path as DestinationPath;
      }
      const destination = destinationAt(target);
      if (!destination || !allowsDestination(workspace, destination) ||
          (target === '/dashboard' && input['view'] === 'feed-health' && !workspace.canManageLayers())) return redirect('/restricted');
      const params = allowedParams(target, input, workspace);
      if (target === path && Object.keys(input).length === Object.keys(params).length &&
          Object.keys(params).every(key => input[key] === params[key])) return true;
      return redirect(target, params);
    })
  );
};

function destinationRoute(path: DestinationPath, loadComponent: Route['loadComponent']): Route {
  return { path: path.slice(1), title: destinationAt(path)?.name, canActivate: [shellGuard], runGuardsAndResolvers: 'always', loadComponent };
}

export const shellRoutes: Routes = [
  { path: '', component: Landing, pathMatch: 'full', data: { landing: true }, canActivate: [shellGuard], runGuardsAndResolvers: 'always' },
  { path: 'restricted', title: 'Restricted access', component: Landing },
  destinationRoute('/map', () => import('./work/work-map').then(module => module.WorkMap)),
  destinationRoute('/cases', () => import('./work/case-table').then(module => module.CaseTable)),
  destinationRoute('/cases/incidents', () => import('./shell-incidents').then(module => module.IncidentScreen)),
  destinationRoute('/cases/official', () => import('./official-message').then(module => module.OfficialMessage)),
  destinationRoute('/returns/field', () => import('./shell-field-reports').then(module => module.FieldReportScreen)),
  destinationRoute('/returns/daily', () => import('./daily-return').then(module => module.DailyReturnView)),
  destinationRoute('/returns/state', () => import('./state-return').then(module => module.StateReturnView)),
  destinationRoute('/returns/situation', () => import('./situation-report').then(module => module.SituationReportView)),
  destinationRoute('/preparation', () => import('./operations-records').then(module => module.OperationsRecords)),
  destinationRoute('/national', () => import('./national/national-portal').then(module => module.NationalPortal)),
  destinationRoute('/national/returns', () => import('./national/national-portal').then(module => module.NationalPortal)),
  destinationRoute('/dashboard', () => import('./dashboard').then(module => module.Dashboard)),
  destinationRoute('/settings/layers', () => import('./layers').then(module => module.Layers)),
  {
    ...destinationRoute('/settings/forms', () => import('./forms/forms-screen').then(module => module.FormsScreen)),
    canDeactivate: [(screen: { confirmLeaving(): boolean | Promise<boolean> }) => screen.confirmLeaving()]
  },
  destinationRoute('/settings/setup', () => import('./shell-setup').then(module => module.SetupScreen)),
  destinationRoute('/settings/units', () => import('./units').then(module => module.Units)),
  destinationRoute('/settings/people', () => import('./people').then(module => module.People)),
  destinationRoute('/settings/gis', () => import('./access-keys').then(module => module.AccessKeys)),
  destinationRoute('/settings/duty', () => import('./duty-roster').then(module => module.DutyRoster)),
  destinationRoute('/settings/incident-response', () => import('./incident-response-settings').then(module => module.IncidentResponseSettings)),
  destinationRoute('/settings/devices', () => import('./devices').then(module => module.Devices)),
  ...['returns', 'settings'].map(path => ({
    path, component: Landing, data: { section: path === 'returns' ? 'Returns' : 'Settings' },
    canActivate: [shellGuard], runGuardsAndResolvers: 'always' as const
  })),
  ...Object.entries(movedPaths).map(([path, target]): Route => ({
    path, redirectTo: ({ queryParams, fragment }) => inject(Router).createUrlTree([target], { queryParams, fragment: fragment ?? undefined })
  })),
  { path: '**', redirectTo: '' }
];
