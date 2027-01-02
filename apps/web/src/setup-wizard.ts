import { translate } from './language';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, ElementRef, Injector, OnInit, afterNextRender, computed, inject, output, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { HlmAlertImports } from '@spartan-ng/helm/alert';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCardImports } from '@spartan-ng/helm/card';
import { HlmFieldImports } from '@spartan-ng/helm/field';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmLabel } from '@spartan-ng/helm/label';
import { HlmRadioGroupImports } from '@spartan-ng/helm/radio-group';
import { HlmSelectImports } from '@spartan-ng/helm/select';
import { HlmTableImports } from '@spartan-ng/helm/table';
import { Observable, forkJoin, of } from 'rxjs';
import { AuthService } from './auth';
import { WEB_CONFIG } from './config';
import { EmptyState } from './ui/empty-state';
import { LiveStatus } from './ui/live-status';
import { DataState, StateRegion } from './ui/state-region';
import { LayerStatus } from './layer-status';
import { StatusBadge } from './ui/status-badge';
import { WorkspaceService } from './workspace';
import { workspaceFormat } from './workspace-format';
import { Icon } from './ui/icon';
import { People } from './people';
import { Units } from './units';

export type StepKey = 'workspace' | 'hierarchy' | 'units' | 'people' | 'forms' | 'finish';
type Labels = Record<string, string>;
interface Level { depth: number; slug: string; labels: Labels; units: number }
interface PresetLevel { slug: string; labels: Labels }
interface Preset { slug: string; name: string; levels: PresetLevel[] }
interface Upload { versionId: string; version: number; status: LayerStatus }
export interface SetupLayer {
  key: string; slug: string; name: string; role: 'hierarchy' | 'forest' | 'exclusion';
  depth?: number; required: boolean; published: boolean; latest: Upload | null;
}
export interface Firms { set: boolean; setAt?: string; hint?: string; source: 'settings' | 'environment' | 'none'; encryption: boolean }
export interface SetupState {
  workspace: { slug: string; name: string }; mode: 'state' | 'national'; preset: string | null;
  hierarchy: string; root: { code: string; path: string; published: boolean } | null; boundarySet: boolean;
  levels: Level[]; layers: SetupLayer[]; steps: Partial<Record<StepKey | 'mode', { status: 'done' | 'skipped'; updatedAt: string }>>;
  firms: Firms; emailEnabled: boolean; finishedAt: string | null; presets: Preset[];
}
interface Invitation { id: string; email: string; role: string; unitPath: string; unitName: string; expiresAt: string; emailStatus: string }
interface Unit { depth: number; code: string; name: string; path: string }
export interface PackForm {
  form: string; title: string; version: number; steps: string[]; status: 'added' | 'present' | 'missing';
  assigned: string[]; skipped?: { step: string; reason: string }[];
}
export interface StarterPack { enabled: boolean; forms: PackForm[] }

const workflowStepLabels: Record<string, string> = {
  team_sent: 'Team sent', reached_site: 'Reached site', first_report: 'First report', final_report: 'Final report'
};

/** The wizard's steps. Each says in one sentence what happens next. */
export const steps: { key: StepKey; label: string; next: string }[] = [
  { key: 'workspace', label: 'State', next: 'Next: choose the levels of your department.' },
  { key: 'hierarchy', label: 'Levels', next: 'Next: list your units and the districts each one covers.' },
  { key: 'units', label: 'Units', next: 'Next: add the people who use Open FIMRA.' },
  { key: 'people', label: 'People', next: 'Next: switch on the starter forms for field reports.' },
  { key: 'forms', label: 'Starter forms', next: 'Next: finish, and the map opens with possible fires in your state.' },
  { key: 'finish', label: 'Finish', next: 'Map files, a NASA key, email and the GIS link are optional. Add them later in Settings.' }
];

export const roleLabels: Record<string, string> = {
  state_admin: 'State administrator', division_officer: 'Division officer', field_staff: 'Field staff'
};

/** The guided first-run wizard (PLAN.md section 7) for a root administrator. */
@Component({
  selector: 'fimra-setup-wizard',
  imports: [NgTemplateOutlet, EmptyState, LiveStatus, People, StateRegion, StatusBadge, Units, HlmAlertImports, HlmButton, HlmCardImports, HlmFieldImports, HlmInput, HlmLabel, HlmRadioGroupImports, HlmSelectImports, HlmTableImports, Icon],
  templateUrl: './setup-wizard.html',
  styleUrl: './setup-wizard.css',
  host: { class: 'block h-full overflow-auto max-md:scroll-pt-16 max-md:scroll-pb-16' }
})
export class SetupWizard implements OnInit {
  protected readonly msg = translate;
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  private readonly destroy = inject(DestroyRef);
  private readonly workspaces = inject(WorkspaceService);
  private readonly base = inject(WEB_CONFIG).apiBaseUrl.replace(/\/$/, '') + '/api/v1/workspaces/' +
    encodeURIComponent(this.workspaces.current()?.slug ?? '');
  private readonly heading = viewChild<ElementRef<HTMLHeadingElement>>('stepHeading');
  private readonly disclosure = viewChild<ElementRef<HTMLDetailsElement>>('stepDisclosure');
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  readonly finished = output<void>();
  readonly dateTime = (value: string) => workspaceFormat.dateTime(new Date(value));
  readonly steps = steps;
  readonly roleLabels = roleLabels;
  readonly roles = Object.keys(roleLabels);
  readonly state = signal<SetupState | null>(null);
  readonly step = signal<StepKey>('workspace');
  readonly setupLoad = signal<DataState>({ kind: 'loading', heading: 'Loading setup' });
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');

  readonly presetSlug = signal('');
  readonly levels = signal<PresetLevel[]>([]);

  readonly pack = signal<StarterPack | null>(null);
  readonly packLoad = signal<DataState>({ kind: 'loading', heading: 'Loading starter forms' });

  readonly invitations = signal<Invitation[]>([]);
  readonly units = signal<Unit[]>([]);
  readonly invitationsLoad = signal<DataState>({ kind: 'loading', heading: 'Loading invitations and units' });
  readonly inviteRole = signal('field_staff');
  readonly inviteUnit = signal('');
  private readonly inviteTried = signal(false);
  readonly unitMissing = computed(() => this.inviteTried() && !this.inviteUnit());
  readonly roleLabel = (role: string) => roleLabels[role] ?? role;
  readonly unitName = (path: string) => {
    const unit = this.units().find(item => item.path === path);
    return unit ? this.unitLabel(unit) : path;
  };

  readonly stepIndex = computed(() => steps.findIndex(item => item.key === this.step()));

  ngOnInit(): void {
    this.load();
  }

  status(key: StepKey): 'done' | 'skipped' | 'todo' {
    const state = this.state();
    // Once this screen can load a workspace, the claim step is complete.
    if (key === 'workspace') return state ? 'done' : 'todo';
    if (key === 'finish') return state?.finishedAt ? 'done' : 'todo';
    return state?.steps[key]?.status ?? 'todo';
  }

  statusLabel(key: StepKey): string {
    return { done: translate('Done'), skipped: translate('Skipped'), todo: translate('To do') }[this.status(key)];
  }

  load(): void {
    this.setupLoad.set({ kind: 'loading', heading: translate('Loading setup') });
    this.http.get<SetupState>(this.base + '/setup').pipe(takeUntilDestroyed(this.destroy)).subscribe({
      next: state => {
        this.apply(state);
        this.setupLoad.set({ kind: 'ready' });
        const next = steps.find(item => this.status(item.key) === 'todo');
        this.go(next?.key ?? 'finish');
      },
      error: error => {
        const detail = this.failureMessage(error);
        this.setupLoad.set(error.status === 403 ?
          { kind: 'forbidden', detail } : { kind: 'error', heading: translate('Could not load setup'), detail });
      }
    });
  }

  go(key: StepKey, notice = ''): void {
    if (this.busy()) return;
    this.step.set(key);
    const disclosure = this.disclosure()?.nativeElement;
    if (disclosure) disclosure.open = false;
    this.error.set('');
    this.notice.set(notice);
    if (key === 'people' && this.state()?.emailEnabled) this.loadInvitations();
    if (key === 'forms') this.loadPack();
    afterNextRender(() => {
      const heading = this.heading()?.nativeElement;
      if (this.step() !== key || !heading) return;
      heading.focus({ preventScroll: true });
      this.host.nativeElement.scrollTop = 0;
    }, { injector: this.injector });
  }

  next(notice = ''): void {
    const following = steps[this.stepIndex() + 1];
    if (following) this.go(following.key, notice);
  }

  // Hierarchy

  choosePreset(slug: string): void {
    const preset = this.state()?.presets.find(item => item.slug === slug);
    if (!preset) return;
    this.presetSlug.set(slug);
    this.levels.set(preset.levels.map(level => ({ slug: level.slug, labels: { ...level.labels } })));
  }

  setLabel(index: number, language: string, value: string): void {
    this.levels.update(levels => levels.map((level, i) =>
      i === index ? { ...level, labels: { ...level.labels, [language]: value } } : level));
  }

  saveHierarchy(): void {
    const levels = this.levels().map(level => ({
      slug: level.slug,
      labels: Object.fromEntries(Object.entries(level.labels).map(([key, value]) => [key, value.trim()]).filter(([, value]) => value))
    }));
    this.run(this.http.post<SetupState>(this.base + '/setup/hierarchy', { preset: this.presetSlug(), levels }), state => {
      this.apply(state);
      this.next(translate('Levels saved.'));
    });
  }

  // Starter forms

  loadPack(): void {
    this.packLoad.set({ kind: 'loading', heading: translate('Loading starter forms') });
    this.http.get<StarterPack>(this.base + '/starter-pack').pipe(takeUntilDestroyed(this.destroy))
      .subscribe({
        next: pack => { this.pack.set(pack); this.packLoad.set({ kind: 'ready' }); },
        error: error => this.packLoad.set({ kind: 'error', heading: translate('Could not load starter forms'), detail: this.failureMessage(error) })
      });
  }

  enablePack(): void {
    this.run(this.http.post<StarterPack>(this.base + '/starter-pack', {}), pack => {
      this.pack.set(pack);
      const kept = pack.forms.filter(form => form.status === 'present').length;
      this.notice.set(translate('The starter forms are on.') +
        (kept ? ' Forms this workspace already had are left as they are.' : ''));
    });
  }

  packUse(form: PackForm): string {
    if (form.steps.length) return 'Filled in at ' + form.steps.map(step => workflowStepLabels[step] ?? step).join(' and ');
    if (form.form === 'manual-fire-report') return translate('Records a fire reported by another source and opens a case');
    return translate('Kept on its own, not on a workflow step');
  }

  packStatus(form: PackForm): string {
    return { added: translate('Added'), present: translate('In this workspace'), missing: translate('Not added') }[form.status];
  }

  // Invitations

  loadInvitations(): void {
    if (!this.units().length) this.invitationsLoad.set({ kind: 'loading', heading: translate('Loading invitations and units') });
    forkJoin({
      list: this.http.get<{ invitations: Invitation[] }>(this.base + '/invitations'),
      scope: this.units().length ? of({ units: this.units() }) : this.http.get<{ units: Unit[] }>(this.base + '/setup/units')
    }).pipe(takeUntilDestroyed(this.destroy)).subscribe({
      next: ({ list, scope }) => {
        this.invitations.set(list.invitations);
        this.units.set(scope.units);
        this.invitationsLoad.set({ kind: 'ready' });
      },
      error: error => this.invitationsLoad.set({
        kind: 'error', heading: translate('Could not load invitations'), detail: this.failureMessage(error), keepContent: !!this.units().length
      })
    });
  }

  unitLabel(unit: Unit): string {
    const level = this.state()?.levels[unit.depth]?.labels['en'] ?? '';
    return unit.name + ' (' + level + ' ' + unit.code + ')';
  }

  invite(form: HTMLFormElement): void {
    if (!form.reportValidity()) return;
    this.inviteTried.set(true);
    if (!this.inviteUnit()) {
      form.querySelector<HTMLElement>('#invite-unit')?.focus();
      return;
    }
    this.inviteTried.set(false);
    const data = new FormData(form);
    const body = { email: String(data.get('email') ?? '').trim(), role: this.inviteRole(), unitPath: this.inviteUnit() };
    this.run(this.http.post(this.base + '/invitations', body), () => {
      (form.querySelector('[name=email]') as HTMLInputElement).value = '';
      this.notice.set(translate('Invitation saved.'));
      this.loadInvitations();
    });
  }

  revoke(item: Invitation): void {
    this.run(this.http.delete<{ invitations: Invitation[] }>(this.base + '/invitations/' + encodeURIComponent(item.id)),
      list => { this.invitations.set(list.invitations); this.notice.set(translate('Invitation revoked.')); });
  }

  // Steps

  markStep(step: StepKey, status: 'done' | 'skipped'): void {
    this.run(this.http.post<SetupState>(this.base + '/setup/steps/' + step, { status }), state => {
      this.apply(state);
      const label = translate(steps.find(item => item.key === step)?.label ?? '');
      this.next(status === 'done' ? translate('{0} saved.', [label]) : translate('{0} skipped.', [label]));
    });
  }

  finish(): void {
    this.run(this.http.post<SetupState>(this.base + '/setup/finish', {}), state => {
      this.apply(state);
      this.finished.emit();
    });
  }

  private apply(state: SetupState): void {
    this.state.set(state);
    if (!this.presetSlug()) {
      const preset = state.presets.find(item => item.slug === state.preset) ?? state.presets[0];
      if (state.preset && state.levels.length > 1) {
        this.presetSlug.set(state.preset);
        this.levels.set(state.levels.map(level => ({ slug: level.slug, labels: { ...level.labels } })));
      } else if (preset) {
        this.choosePreset(preset.slug);
      }
    }
  }

  private run<T>(request: Observable<T>, next: (value: T) => void): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    request.pipe(takeUntilDestroyed(this.destroy)).subscribe({
      next: value => { this.busy.set(false); next(value); },
      error: error => { this.busy.set(false); this.error.set(this.failureMessage(error)); }
    });
  }

  private failureMessage(error: HttpErrorResponse): string {
    if (error.status === 401) this.auth.sessionEnded();
    return typeof error.error?.error === 'string' ? error.error.error : translate('The setup request failed. Try again.');
  }
}
