import { HttpClient } from '@angular/common/http';
import { DestroyRef, Injectable, computed, effect, inject, signal } from '@angular/core';
import { AuthService } from '../auth';
import { WEB_CONFIG } from '../config';
import { ShellNavigation } from '../shell-navigation';
import type { DataState } from '../ui/state-region';
import { translate } from '../language';
import { WorkspaceService } from '../workspace';
import { isBucket, readWindow, windowBounds, type WorkPanel } from './work';

/** Classes drawn on the map: hotspots in and near tree cover, and steady heat as open rings. */
export const landClasses = { tree: ['inside', 'near_edge'], all: ['inside', 'near_edge', 'outside'] } as const;

/**
 * What the map page, Cases and My work show, read from the address. The panel numbers and the map
 * tiles ask the server with the same window, so the dots and the numbers always agree.
 */
@Injectable()
export class WorkData {
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  private readonly workspace = inject(WorkspaceService);
  private readonly navigation = inject(ShellNavigation);
  private readonly base = inject(WEB_CONFIG).apiBaseUrl.replace(/\/$/, '');

  readonly endpoint = computed(() => {
    const current = this.workspace.current();
    return current ? this.base + '/api/v1/workspaces/' + encodeURIComponent(current.slug) : '';
  });
  readonly window = computed(() => readWindow(this.navigation.query().get('window')));
  readonly large = computed(() => this.navigation.query().get('large') === '1');
  readonly unitPath = computed(() => this.navigation.query().get('unitPath') ?? '');
  readonly bucket = computed(() => {
    const value = this.navigation.query().get('work');
    return isBucket(value) ? value : null;
  });
  readonly land = computed<'tree' | 'all'>(() => this.navigation.query().get('land') === 'all' ? 'all' : 'tree');
  readonly steady = computed(() => this.navigation.query().get('steady') !== '0');

  /** The minute the numbers were asked for. Moves on each refresh. */
  readonly asked = signal(Date.now());
  private readonly bounds = computed(() => windowBounds(this.window(), new Date(this.asked())));
  readonly query = computed(() => {
    const { from, to } = this.bounds();
    const params = new URLSearchParams({ from: from.toISOString(), to: to.toISOString(),
      classes: [...landClasses[this.land()], ...(this.steady() ? ['fixed_heat_source'] : [])].join(',') });
    if (this.large()) params.set('large', 'true');
    if (this.unitPath()) params.set('unitPath', this.unitPath());
    return params.toString();
  });
  readonly tileUrl = computed(() => this.endpoint() && this.endpoint() + '/tiles/detections/{z}/{x}/{y}.mvt?' + this.query());

  readonly panel = signal<WorkPanel | null>(null);
  readonly failed = signal(false);
  readonly state = computed<DataState>(() => {
    if (this.failed()) return { kind: 'error', keepContent: !!this.panel(), heading: translate('Could not load the work numbers') };
    return this.panel() ? { kind: 'ready' } : { kind: 'loading', heading: translate('Loading cases…') };
  });

  constructor() {
    effect(onCleanup => {
      const endpoint = this.endpoint();
      const query = this.query();
      this.failed.set(false);
      if (!endpoint) return;
      const request = this.http.get<WorkPanel>(endpoint + '/work?' + query).subscribe({
        next: panel => this.panel.set(panel),
        error: error => {
          if (error.status === 401) this.auth.sessionEnded();
          else if (error.status === 403) this.workspace.deny();
          else this.failed.set(true);
        }
      });
      onCleanup(() => request.unsubscribe());
    });
    const timer = setInterval(() => this.refresh(), 60_000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  /** Ask again for the numbers and the dots, at the same new time. */
  refresh(): void {
    this.asked.set(Date.now());
  }
}
