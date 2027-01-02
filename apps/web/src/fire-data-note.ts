import { translate } from './language';
import { HttpClient } from '@angular/common/http';
import { Component, effect, inject, signal } from '@angular/core';
import { switchMap, timer } from 'rxjs';
import { WEB_CONFIG } from './config';
import { ShellIcon } from './ui/shell-icon';
import { WorkspaceService } from './workspace';
import { workspaceFormat } from './workspace-format';

/** How old the newest fire data from fimra.cloud is, for every member. */
export interface FireDataStatus {
  available: boolean; on: boolean; newestAt: string | null; checkedAt: string | null; failedAt: string | null;
  late: boolean; lateAfterMinutes: number; canChange: boolean;
}

export function fireDataUrl(config: { apiBaseUrl: string }, slug: string): string {
  return config.apiBaseUrl.replace(/\/$/, '') + '/api/v1/workspaces/' + encodeURIComponent(slug) + '/fire-data';
}

export const when = (value: string | null) => value ? workspaceFormat.dateTime(new Date(value)) : '';

/** A plain note on every page while the Fire Map data is late. */
@Component({
  selector: 'fimra-fire-data-note',
  imports: [ShellIcon],
  template: `
    @if (status(); as data) {
      @if (data.on && data.late) {
        <p class="fire-data-late flex items-start gap-2 rounded-control border border-border border-s-4 border-s-foreground bg-card px-3 py-2" role="status">
          <svg fimraIcon="clock" aria-hidden="true" class="mt-0.5 size-4 shrink-0"></svg>
          <span><strong>{{ msg('Fire data from fimra.cloud is late.') }}</strong>
            {{ data.newestAt ? msg('The newest is from {0}.', [when(data.newestAt)]) : msg('No fire data has arrived yet.') }}
            {{ msg('Possible fires may be missing until it catches up. A NASA key saved in Settings fills the gap.') }}</span>
        </p>
      }
    }
  `
})
export class FireDataNote {
  protected readonly msg = translate;
  protected readonly when = when;
  private readonly http = inject(HttpClient);
  private readonly config = inject(WEB_CONFIG);
  private readonly workspace = inject(WorkspaceService);
  readonly status = signal<FireDataStatus | null>(null);

  constructor() {
    effect(onCleanup => {
      const slug = this.workspace.current()?.kind === 'national' ? '' : this.workspace.current()?.slug;
      this.status.set(null);
      if (!slug) return;
      const polling = timer(0, 5 * 60_000).pipe(switchMap(() => this.http.get<FireDataStatus>(fireDataUrl(this.config, slug))))
        .subscribe({ next: status => this.status.set(status), error: () => this.status.set(null) });
      onCleanup(() => polling.unsubscribe());
    });
  }
}
