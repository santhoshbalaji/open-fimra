import { translate } from './language';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { HlmAlertImports } from '@spartan-ng/helm/alert';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCardImports } from '@spartan-ng/helm/card';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmTableImports } from '@spartan-ng/helm/table';
import { HlmTextarea } from '@spartan-ng/helm/textarea';
import { AuthService } from './auth';
import { WEB_CONFIG } from './config';
import { ConfirmDialog } from './ui/confirm-dialog';
import { DataState, StateRegion } from './ui/state-region';
import { WorkspaceService } from './workspace';

export interface UnitLevel { depth: number; slug: string; labels: Record<string, string> }
export interface ListedUnit {
  id: string; depth: number; code: string; name: string; path: string; parentPath: string;
  districts: string[]; people: number; openCases: number; mapped: boolean;
}
export interface UnitsPage { state: string; levels: UnitLevel[]; units: ListedUnit[]; districts: string[]; maxRows: number }
export interface CheckedUnit { row: number; name: string; level: string; parent: string; problems: string[] }
interface UnitRow { name: string; level: string; parent: string; districts: string; code?: string }

/** Units from a list: the state administrator types, pastes or uploads units with the districts each covers. */
@Component({
  selector: 'fimra-units',
  imports: [HlmAlertImports, HlmButton, HlmCardImports, HlmDialogImports, HlmInput, HlmTableImports, HlmTextarea, StateRegion],
  templateUrl: './units.html',
  styleUrl: './people.css',
  host: { class: 'block min-w-0' }
})
export class Units {
  protected readonly msg = translate;
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  private readonly config = inject(WEB_CONFIG);
  private readonly workspace = inject(WorkspaceService);
  private readonly confirmDialog = inject(ConfirmDialog);
  /** In the setup wizard the page is one step, so it keeps its own headings smaller. */
  readonly inSetup = input(false);
  private readonly endpoint = computed(() => {
    const workspace = this.workspace.current();
    return workspace ? this.config.apiBaseUrl.replace(/\/$/, '') + '/api/v1/workspaces/' + workspace.slug + '/units' : '';
  });
  private readonly revision = signal(0);
  readonly page = signal<UnitsPage | null>(null);
  readonly readError = signal('');
  readonly error = signal('');
  readonly notice = signal('');
  readonly busy = signal(false);
  readonly loadingState: DataState = { kind: 'loading', heading: 'Loading units' };
  readonly adding = signal<'' | 'one' | 'sheet' | 'levels'>('');
  readonly checked = signal<CheckedUnit[] | null>(null);
  readonly skipped = signal<CheckedUnit[]>([]);
  readonly editing = signal<ListedUnit | null>(null);
  readonly states = signal<{ code: string; name: string }[] | null>(null);
  private lastBody: FormData | { text: string } | null = null;

  readonly goodRows = computed(() => (this.checked() ?? []).filter(row => !row.problems.length));
  /** Units that can hold others: any level above the last. */
  readonly parents = computed(() => {
    const page = this.page();
    return page ? page.units.filter(unit => unit.depth < page.levels.length - 1) : [];
  });

  constructor() {
    effect(onCleanup => {
      const url = this.endpoint();
      this.revision();
      this.readError.set('');
      if (!url) return;
      const request = this.http.get<UnitsPage>(url).subscribe({
        next: page => this.page.set(page),
        error: (error: HttpErrorResponse) => this.readError.set(this.message(error, 'Could not load the units.'))
      });
      onCleanup(() => request.unsubscribe());
    });
  }

  levelName(depth: number): string {
    const labels = this.page()?.levels[depth]?.labels ?? {};
    return labels['en'] ?? '';
  }

  indent(unit: ListedUnit): string {
    return '\u00a0\u00a0'.repeat(unit.depth) + unit.name;
  }

  parentName(path: string): string {
    return this.page()?.units.find(unit => unit.path === path)?.name ?? '';
  }

  retry(): void {
    this.revision.update(value => value + 1);
  }

  open(kind: 'one' | 'sheet' | 'levels'): void {
    this.adding.set(this.adding() === kind ? '' : kind);
    this.checked.set(null);
    this.skipped.set([]);
    this.error.set('');
    this.notice.set('');
  }

  async addOne(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    const parent = this.page()?.units.find(unit => unit.path === data.get('parent'));
    const body: UnitRow = {
      name: String(data.get('name') ?? ''), level: String(data.get('level') ?? ''),
      parent: parent && parent.depth > 0 ? parent.path : '', districts: data.getAll('district').map(String).join(';')
    };
    await this.run('Could not add the unit.', async () => {
      const page = await firstValueFrom(this.http.post<UnitsPage>(this.endpoint(), body));
      this.page.set(page);
      form.reset();
      this.notice.set(translate('{0} added.', [body.name.trim()]));
    });
  }

  async downloadTemplate(): Promise<void> {
    await this.run('Could not download the template.', async () => {
      const file = await firstValueFrom(this.http.get(this.endpoint() + '/template/xlsx', { responseType: 'blob' }));
      const link = document.createElement('a');
      link.href = URL.createObjectURL(file);
      link.download = 'units.xlsx';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href));
    });
  }

  async check(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const fields = new FormData(event.currentTarget as HTMLFormElement);
    const file = fields.get('file');
    const text = String(fields.get('text') ?? '').trim();
    let body: FormData | { text: string };
    if (file instanceof File && file.size) {
      body = new FormData();
      body.append('file', file);
    } else if (text) {
      body = { text };
    } else {
      this.error.set('Choose a file or paste the rows.');
      return;
    }
    this.checked.set(null);
    this.skipped.set([]);
    await this.run('Could not check the rows.', async () => {
      const result = await firstValueFrom(this.http.post<{ rows: CheckedUnit[] }>(this.endpoint() + '/check', body));
      this.checked.set(result.rows);
      // The same file or text is sent again to add; the server checks it once more.
      this.lastBody = body;
    });
  }

  async addChecked(): Promise<void> {
    if (!this.goodRows().length || !this.lastBody) return;
    const body = this.lastBody;
    const added = this.goodRows().length;
    await this.run('Could not add the units.', async () => {
      const result = await firstValueFrom(this.http.post<UnitsPage & { skipped: CheckedUnit[] }>(this.endpoint() + '/batch', body));
      this.page.set(result);
      this.checked.set(null);
      this.skipped.set(result.skipped);
      this.notice.set(added === 1 ? translate('1 unit added.') : translate('{0} units added.', [added]));
      if (!result.skipped.length) this.adding.set('');
    });
  }

  async saveLevels(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    const levels = (this.page()?.levels ?? []).map(level => ({
      depth: level.depth, labels: { ...level.labels, en: String(data.get('level-' + level.depth) ?? '').trim() }
    }));
    await this.run('Could not rename the levels.', async () => {
      this.page.set(await firstValueFrom(this.http.put<UnitsPage>(this.endpoint() + '/levels', { levels })));
      this.adding.set('');
      this.notice.set(translate('Level names saved.'));
    });
  }

  async change(event: SubmitEvent, unit: ListedUnit): Promise<void> {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    const body: Record<string, unknown> = { districts: data.getAll('district').map(String) };
    const name = String(data.get('name') ?? '').trim();
    const parent = String(data.get('parent') ?? '');
    if (!unit.mapped && name !== unit.name) body['name'] = name;
    if (unit.depth > 0 && parent && parent !== unit.parentPath) body['parentPath'] = parent;
    await this.run('Could not save the change.', async () => {
      this.page.set(await firstValueFrom(this.http.put<UnitsPage>(this.endpoint() + '/' + unit.id, body)));
      this.editing.set(null);
      this.notice.set(translate('{0} saved.', [name || unit.name]));
    });
  }

  async close(unit: ListedUnit, trigger: HTMLElement): Promise<void> {
    if (!await this.confirmDialog.open({
      heading: translate('Close {0}?', [unit.name]), confirmLabel: 'Close unit', destructive: true, trigger,
      detail: 'It leaves the list and gets no new cases. Its past cases and reports keep its name.'
    })) return;
    await this.run('Could not close the unit.', async () => {
      this.page.set(await firstValueFrom(this.http.post<UnitsPage>(this.endpoint() + '/' + unit.id + '/close', null)));
      this.notice.set(translate('{0} closed.', [unit.name]));
    });
  }

  async findStates(): Promise<void> {
    await this.run('Could not read the list of states.', async () => {
      const base = this.config.apiBaseUrl.replace(/\/$/, '');
      const list = await firstValueFrom(this.http.get<{ states: { code: string; name: string }[] }>(base + '/api/v1/setup/states'));
      this.states.set(list.states);
    });
  }

  async loadDistricts(stateCode: string): Promise<void> {
    await this.run('Could not load the district list.', async () => {
      this.page.set(await firstValueFrom(this.http.post<UnitsPage>(this.endpoint() + '/districts', { stateCode })));
      this.notice.set(translate('District list loaded.'));
    });
  }

  private async run(fallback: string, work: () => Promise<void>): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      await work();
    } catch (error) {
      this.error.set(error instanceof HttpErrorResponse ? this.message(error, fallback) : fallback);
    } finally {
      this.busy.set(false);
    }
  }

  private message(error: HttpErrorResponse, fallback: string): string {
    if (error.status === 401) this.auth.sessionEnded();
    return typeof error.error?.error === 'string' && error.error.error || fallback;
  }
}
