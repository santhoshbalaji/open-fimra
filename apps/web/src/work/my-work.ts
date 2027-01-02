import { HttpClient } from '@angular/common/http';
import { Component, computed, effect, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthService } from '../auth';
import { translate } from '../language';
import { casePlace, type AlertPage, type AlertRow } from '../cases';
import { ShellNavigation } from '../shell-navigation';
import { Icon } from '../ui/icon';
import { StateRegion, type DataState } from '../ui/state-region';
import { WorkspaceService } from '../workspace';
import { WorkData } from './work-data';
import { actionWords, clock, dueWords } from './work';

/** The first page for field staff and range officers on a phone: their cases by due time and help asked. */
@Component({
  selector: 'fimra-my-work',
  imports: [Icon, RouterLink, StateRegion],
  providers: [WorkData],
  templateUrl: './my-work.html',
  styleUrl: './my-work.css'
})
export class MyWork {
  protected readonly msg = translate;
  protected readonly data = inject(WorkData);
  protected readonly navigation = inject(ShellNavigation);
  private readonly workspace = inject(WorkspaceService);
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  protected readonly dueWords = dueWords;
  protected readonly actionWords = actionWords;
  protected readonly casePlace = casePlace;
  protected readonly rows = signal<AlertRow[] | null>(null);
  private readonly failed = signal(false);
  protected readonly now = signal(Date.now());
  protected readonly state = computed<DataState>(() => this.failed() ? { kind: 'error', heading: translate('Could not load your cases') }
    : this.rows() ? { kind: 'ready' } : { kind: 'loading', heading: translate('Loading cases…') });
  protected readonly area = computed(() => this.workspace.jurisdictions().map(([, name]) => name).join(', '));
  protected readonly updated = computed(() => clock(new Date(this.data.asked())));
  /** Cases another unit asked this one to help with. */
  protected readonly helping = computed(() => (this.rows() ?? []).filter(row => row.support_requests?.length));

  constructor() {
    effect(onCleanup => {
      const endpoint = this.data.endpoint();
      this.data.asked();
      if (!endpoint) return;
      const request = this.http.get<AlertPage>(endpoint + '/alerts', { params: { group: 'active', sort: 'due', limit: 50 } }).subscribe({
        next: page => {
          this.rows.set(page.items);
          this.failed.set(false);
          this.now.set(Date.now());
        },
        error: error => {
          if (error.status === 401) this.auth.sessionEnded();
          this.failed.set(true);
        }
      });
      onCleanup(() => request.unsubscribe());
    });
  }
}
