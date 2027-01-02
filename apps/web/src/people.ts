import { translate } from './language';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { HlmAlertImports } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCardImports } from '@spartan-ng/helm/card';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmTableImports } from '@spartan-ng/helm/table';
import { HlmTextarea } from '@spartan-ng/helm/textarea';
import { AuthService } from './auth';
import { WEB_CONFIG } from './config';
import { ConfirmDialog } from './ui/confirm-dialog';
import { EmptyState } from './ui/empty-state';
import { DataState, StateRegion } from './ui/state-region';
import { WorkspaceService } from './workspace';
import { workspaceFormat } from './workspace-format';

export interface PersonRole { role: string; label: string; unitPath: string; unitName: string; level: string }
export interface Person {
  id: string; name: string; userId: string; phone: string | null; roles: PersonRole[];
  stopped: boolean; lastSeenAt: string | null; self: boolean;
}
export interface PeopleUnit { path: string; code: string; name: string; level: string; depth: number }
export interface PeoplePage {
  people: Person[]; units: PeopleUnit[]; roles: { slug: string; label: string }[];
  accounts: boolean; activeAdmins: number; maxRows: number;
}
export interface CheckedRow {
  row: number; name: string; userId: string; role: string; unitPath: string; unitName: string; phone: string; problems: string[];
}
interface Added { person: Person; password: string }
/** A first password to hand over, on a printed slip or in a message. */
export interface Slip { name: string; userId: string; password: string; unit: string }

const roleNames: Record<string, string> = {
  state_admin: 'State administrator', division_officer: 'Division officer', range_officer: 'Range officer',
  field_staff: 'Field staff', district_liaison: 'District liaison', community_caller: 'Community caller'
};

/** People: the state administrator adds accounts without email, and resets, stops and starts them. */
@Component({
  selector: 'fimra-people',
  imports: [EmptyState, HlmAlertImports, HlmBadge, HlmButton, HlmCardImports, HlmDialogImports, HlmInput, HlmTableImports,
    HlmTextarea, StateRegion],
  templateUrl: './people.html',
  styleUrl: './people.css',
  host: { class: 'block min-w-0' }
})
export class People {
  protected readonly msg = translate;
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  private readonly config = inject(WEB_CONFIG);
  private readonly workspace = inject(WorkspaceService);
  private readonly confirmDialog = inject(ConfirmDialog);
  /** In the setup wizard the page is one step and takes no page margins. */
  readonly inSetup = input(false);
  private readonly endpoint = computed(() => {
    const workspace = this.workspace.current();
    return workspace ? this.config.apiBaseUrl.replace(/\/$/, '') + '/api/v1/workspaces/' + workspace.slug + '/people' : '';
  });
  private readonly revision = signal(0);
  readonly page = signal<PeoplePage | null>(null);
  readonly readError = signal('');
  readonly error = signal('');
  readonly busy = signal(false);
  readonly loadingState: DataState = { kind: 'loading', heading: 'Loading people' };

  readonly search = signal('');
  readonly roleFilter = signal('');
  readonly unitFilter = signal('');
  readonly adding = signal<'' | 'one' | 'sheet'>('');
  readonly addProblems = signal<string[]>([]);
  readonly checked = signal<CheckedRow[] | null>(null);
  readonly skipped = signal<CheckedRow[]>([]);
  readonly editing = signal<Person | null>(null);
  readonly slips = signal<Slip[]>([]);
  readonly copied = signal('');
  readonly address = globalThis.location?.origin ?? '';

  readonly shown = computed(() => {
    const page = this.page();
    if (!page) return [];
    const words = this.search().toLowerCase().split(/\s+/).filter(Boolean);
    const role = this.roleFilter();
    const unit = this.unitFilter();
    return page.people.filter(person => {
      const text = [person.name, person.userId, person.phone ?? '', ...person.roles.map(item => item.unitName)].join(' ').toLowerCase();
      return words.every(word => text.includes(word)) &&
        (!role || person.roles.some(item => item.role === role)) &&
        (!unit || person.roles.some(item => item.unitPath === unit || item.unitPath.startsWith(unit + '.')));
    });
  });
  readonly goodRows = computed(() => (this.checked() ?? []).filter(row => !row.problems.length));

  constructor() {
    effect(onCleanup => {
      const url = this.endpoint();
      this.revision();
      this.readError.set('');
      if (!url) return;
      const request = this.http.get<PeoplePage>(url).subscribe({
        next: page => this.page.set(page),
        error: (error: HttpErrorResponse) => this.readError.set(this.message(error, 'Could not load people.'))
      });
      onCleanup(() => request.unsubscribe());
    });
  }

  roleName(slug: string): string {
    return translate(roleNames[slug] ?? slug.replaceAll('_', ' '));
  }

  unitLabel(unit: PeopleUnit): string {
    return '\u00a0\u00a0'.repeat(unit.depth) + unit.name + ' (' + translate(unit.level) + ')';
  }

  signedIn(person: Person): string {
    return person.lastSeenAt ? translate('Last seen {0}', [workspaceFormat.dateTime(new Date(person.lastSeenAt))]) :
      translate('Has not signed in yet');
  }

  retry(): void {
    this.revision.update(value => value + 1);
  }

  open(kind: 'one' | 'sheet'): void {
    this.adding.set(this.adding() === kind ? '' : kind);
    this.addProblems.set([]);
    this.checked.set(null);
    this.skipped.set([]);
    this.error.set('');
  }

  async addOne(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const fields = Object.fromEntries(new FormData(form)) as Record<string, string>;
    this.addProblems.set([]);
    await this.run('Could not add the person.', async () => {
      const added = await firstValueFrom(this.http.post<Added>(this.endpoint(), fields));
      form.reset();
      this.adding.set('');
      this.showSlips([added]);
    }, problems => this.addProblems.set(problems));
  }

  async downloadTemplate(): Promise<void> {
    await this.run('Could not download the template.', async () => {
      const file = await firstValueFrom(this.http.get(this.endpoint() + '/template/xlsx', { responseType: 'blob' }));
      const link = document.createElement('a');
      link.href = URL.createObjectURL(file);
      link.download = 'people.xlsx';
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
      const result = await firstValueFrom(this.http.post<{ rows: CheckedRow[] }>(this.endpoint() + '/check', body));
      this.checked.set(result.rows);
    });
  }

  async addChecked(): Promise<void> {
    const rows = this.goodRows().map(({ name, userId, role, unitPath, phone }) => ({ name, userId, role, unitPath, phone }));
    if (!rows.length) return;
    await this.run('Could not add the people.', async () => {
      const result = await firstValueFrom(this.http.post<{ added: Added[]; skipped: CheckedRow[] }>(this.endpoint() + '/batch', { rows }));
      this.checked.set(null);
      this.skipped.set(result.skipped);
      if (!result.skipped.length) this.adding.set('');
      this.showSlips(result.added);
    });
  }

  async change(event: SubmitEvent, person: Person): Promise<void> {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget as HTMLFormElement)) as Record<string, string>;
    const role = person.roles[0];
    const body: Record<string, string> = { name: fields['name'], phone: fields['phone'] };
    if (fields['role'] && (fields['role'] !== role?.role || fields['unitPath'] !== role?.unitPath)) {
      body['role'] = fields['role'];
      body['unitPath'] = fields['unitPath'];
    }
    await this.run('Could not save the change.', async () => {
      await firstValueFrom(this.http.put(this.endpoint() + '/' + person.id, body));
      this.editing.set(null);
      this.retry();
    });
  }

  async act(person: Person, action: 'reset' | 'stop' | 'start' | 'sign-out', trigger: HTMLElement): Promise<void> {
    const asks = {
      reset: { heading: translate('Reset the password of {0}?', [person.name]), confirmLabel: 'Reset password',
        detail: 'Their password stops working at once. You get a new first password to give them.' },
      stop: { heading: translate('Stop the account of {0}?', [person.name]), confirmLabel: 'Stop account', destructive: true,
        detail: 'They cannot sign in, and the app refuses their phone at once. You can start the account again later.' },
      'sign-out': { heading: translate('End the sessions of {0}?', [person.name]), confirmLabel: 'End sessions',
        detail: 'Every sign-in of this account ends, on the web and on phones.' }
    } as const;
    if (action !== 'start' && !await this.confirmDialog.open({ ...asks[action], trigger })) return;
    await this.run('Could not change the account.', async () => {
      const result = await firstValueFrom(this.http.post<{ password?: string }>(this.endpoint() + '/' + person.id + '/' + action, null));
      if (result.password) this.showSlips([{ person, password: result.password }]);
      else this.retry();
    });
  }

  async copy(slip: Slip): Promise<void> {
    await navigator.clipboard.writeText(this.messageFor(slip));
    this.copied.set(slip.userId);
  }

  messageFor(slip: Slip): string {
    return [
      translate('Open FIMRA account for {0}', [slip.name]),
      translate('Address: {0}', [this.address]),
      translate('User ID: {0}', [slip.userId]),
      translate('First password: {0}', [slip.password]),
      translate('Sign in with these, then choose your own password.')
    ].join('\n');
  }

  print(): void {
    globalThis.print();
  }

  closeSlips(): void {
    this.slips.set([]);
    this.copied.set('');
  }

  private showSlips(added: Added[]): void {
    this.copied.set('');
    this.slips.set(added.map(({ person, password }) => ({
      name: person.name, userId: person.userId, password, unit: person.roles[0]?.unitName ?? ''
    })));
    this.retry();
  }

  private async run(fallback: string, work: () => Promise<void>, problems?: (list: string[]) => void): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await work();
    } catch (error) {
      const response = error instanceof HttpErrorResponse ? error : null;
      const list = response?.error?.problems;
      if (problems && Array.isArray(list)) problems(list);
      else this.error.set(response ? this.message(response, fallback) : fallback);
      this.retry();
    } finally {
      this.busy.set(false);
    }
  }

  private message(error: HttpErrorResponse, fallback: string): string {
    if (error.status === 401) this.auth.sessionEnded();
    return typeof error.error?.error === 'string' && error.error.error || fallback;
  }
}
