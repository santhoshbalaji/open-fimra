import { HttpClient } from '@angular/common/http';
import { Component, computed, effect, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { AuthService } from '../auth';
import { ExportDialog } from '../export-dialog';
import { translate } from '../language';
import { casePlace, type AlertPage, type AlertRow } from '../cases';
import { ShellNavigation } from '../shell-navigation';
import { Icon } from '../ui/icon';
import { StateRegion, type DataState } from '../ui/state-region';
import { WorkData } from './work-data';
import { actionWords, bucketWords, clock, dueWords, workBuckets, type WorkBucket } from './work';

const pageSize = 25;

/** All open cases as one table: work lists as tabs, due first. */
@Component({
  selector: 'fimra-case-table',
  imports: [HlmButtonImports, HlmDialogImports, ExportDialog, Icon, RouterLink, StateRegion],
  providers: [WorkData],
  templateUrl: './case-table.html',
  styleUrl: './case-table.css'
})
export class CaseTable {
  protected readonly msg = translate;
  protected readonly data = inject(WorkData);
  protected readonly navigation = inject(ShellNavigation);
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  protected readonly buckets = workBuckets;
  protected readonly bucketWords = bucketWords;
  protected readonly dueWords = dueWords;
  protected readonly actionWords = actionWords;
  protected readonly casePlace = casePlace;
  protected readonly newest = computed(() => this.navigation.query().get('sort') === 'newest');
  protected readonly rows = signal<AlertRow[] | null>(null);
  private readonly failed = signal(false);
  protected readonly state = computed<DataState>(() => this.failed() ? { kind: 'error', heading: translate('Could not load cases') }
    : this.rows() ? { kind: 'ready' } : { kind: 'loading', heading: translate('Loading cases…') });
  /** Cursors of the pages before this one, so Previous works without the server keeping state. */
  private readonly cursors = signal<string[]>([]);
  private readonly cursor = signal<string | null>(null);
  protected readonly next = signal<string | null>(null);
  protected readonly first = computed(() => this.cursors().length * pageSize + 1);
  protected readonly now = signal(Date.now());
  protected readonly stamp = computed(() => {
    const at = new Date(this.data.asked());
    return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(at) + ' · ' + clock(at);
  });
  protected readonly total = computed(() => {
    const panel = this.data.panel();
    const bucket = this.data.bucket();
    return panel ? bucket ? panel.buckets[bucket] : panel.open : 0;
  });
  /** The unit filter: the units above the chosen one, the chosen one and the ones below it. */
  protected readonly unitChoices = computed(() => {
    const panel = this.data.panel();
    if (!panel) return [];
    return [...panel.trail, ...(panel.unit ? [panel.unit] : []), ...panel.units.map(unit => ({ path: unit.path, name: '— ' + unit.name }))];
  });

  constructor() {
    effect(onCleanup => {
      const endpoint = this.data.endpoint();
      const bucket = this.data.bucket();
      const unitPath = this.data.unitPath();
      const cursor = this.cursor();
      this.data.asked();
      this.failed.set(false);
      if (!endpoint) return;
      const params: Record<string, string | number> = { sort: this.newest() ? 'newest' : 'due', limit: pageSize, group: 'active' };
      if (bucket) params['bucket'] = bucket;
      if (unitPath) params['unitPath'] = unitPath;
      if (this.data.large()) params['large'] = 'true';
      if (cursor) params['cursor'] = cursor;
      const request = this.http.get<AlertPage>(endpoint + '/alerts', { params }).subscribe({
        next: page => {
          this.rows.set(page.items);
          this.next.set(page.nextCursor ?? null);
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

  protected show(changes: { work?: WorkBucket | null; unitPath?: string | null; sort?: string | null }): void {
    this.cursors.set([]);
    this.cursor.set(null);
    this.rows.set(null);
    this.navigation.update(changes);
  }

  protected page(forward: boolean): void {
    if (forward) {
      const next = this.next();
      if (!next) return;
      this.cursors.update(list => [...list, this.cursor() ?? '']);
      this.cursor.set(next);
    } else {
      const list = this.cursors();
      if (!list.length) return;
      this.cursor.set(list.at(-1) || null);
      this.cursors.set(list.slice(0, -1));
    }
  }

  protected where(row: AlertRow): string {
    return [row.range_name, row.division_name].filter(Boolean).join(', ') || translate('No unit chosen yet');
  }
}
