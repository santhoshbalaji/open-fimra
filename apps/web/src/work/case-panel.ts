import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, afterNextRender, computed, effect, inject, Injector, input, model, output, signal, viewChild, type ElementRef } from '@angular/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { AuthService } from '../auth';
import { classes } from '../detection-classes';
import { placesOf, triageReasons, type PlaceLevel } from '../detections';
import { AlertReports } from '../forms/alert-reports';
import { translate } from '../language';
import { casePlace, nextWords, type AlertRow, type CaseLead } from '../cases';
import { Icon } from '../ui/icon';
import { LiveStatus } from '../ui/live-status';
import { StateRegion, type DataState } from '../ui/state-region';
import { Timeline } from '../ui/timeline';
import { Workflow } from '../workflow';
import { LeadChooser } from './lead-chooser';
import { caseMessage, clock } from './work';

export interface Pass { at: string; satellite: string; instrument: string; hotspots: number; pixels: { id: string; longitude: number; latitude: number; scan: number; track: number }[] }
interface CaseContext { passes: Pass[]; seenBefore: { season: number; hotspots: number }[]; pictures: number }
interface UnitChoice { id: string; name: string; level: string; suggested: boolean }
type UnitMode = 'assign' | 'transfer' | 'support';
const unitModes: Record<UnitMode, { title: string; path: string; done: string }> = {
  assign: { title: 'Choose a unit', path: '/assignment', done: 'Given to {0}' },
  transfer: { title: 'Hand over', path: '/assignment', done: 'Handed over to {0}' },
  support: { title: 'Ask for help', path: '/support', done: 'Help asked from {0}' }
};

/** One case in the map's side panel, in the order staff need it. */
@Component({
  selector: 'fimra-case-panel',
  imports: [HlmButtonImports, AlertReports, Icon, LeadChooser, LiveStatus, StateRegion, Timeline, Workflow],
  templateUrl: './case-panel.html'
})
export class CasePanel {
  protected readonly msg = translate;
  protected readonly clock = clock;
  /** The workspace's API address. */
  readonly endpoint = input.required<string>();
  readonly id = input.required<string>();
  readonly levels = input<readonly PlaceLevel[]>([]);
  readonly now = input(Date.now());
  /** Where the back step goes, in words. */
  readonly backLabel = input('');
  /** The pass shown strongly on the map; -1 shows all passes alike. */
  readonly pass = model(-1);
  readonly back = output<void>();
  readonly changed = output<void>();
  readonly passes = output<Pass[]>();
  readonly located = output<AlertRow>();

  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  private readonly injector = inject(Injector);
  protected readonly row = signal<AlertRow | null>(null);
  protected readonly context = signal<CaseContext | null>(null);
  private readonly failed = signal(false);
  protected readonly state = computed<DataState>(() => this.failed() ? { kind: 'error', heading: translate('This case could not be opened.') }
    : this.row() ? { kind: 'ready' } : { kind: 'loading', heading: translate('Loading case…') });
  private readonly version = signal(0);
  protected readonly url = computed(() => this.endpoint() + '/alerts/' + this.id());
  protected readonly workflow = viewChild(Workflow);
  private readonly reports = viewChild(AlertReports);
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  protected readonly choosingLead = signal(false);
  protected readonly unitMode = signal<UnitMode | null>(null);
  protected readonly unitWords = unitModes;
  protected readonly units = signal<UnitChoice[] | null>(null);
  protected readonly unit = signal('');
  protected readonly reason = signal('');
  protected readonly notice = signal('');
  protected readonly busy = signal(false);
  private trigger?: HTMLElement;

  protected readonly places = computed(() => {
    const row = this.row();
    return row ? placesOf(row, this.levels()).filter(place => place.name) : [];
  });
  protected readonly title = computed(() => {
    const row = this.row();
    return translate('Case {0}', [this.id()]) + (row ? ' · ' + (this.places()[0]?.name ?? casePlace(row)) : '');
  });
  /** Why the map gave the case to no unit. */
  protected readonly unplaced = computed(() => {
    const row = this.row();
    return row?.queue === 'triage' ? translate(triageReasons[row.triage ?? 'no_unit'] ?? triageReasons['no_unit']) : '';
  });
  /** A case without a unit needs one before any step. */
  protected readonly unitFirst = computed(() => {
    const row = this.row();
    return row?.can_assign && row.queue !== 'unit' ? { label: 'Choose a unit', run: (trigger: HTMLElement) => this.openUnits('assign', trigger) } : null;
  });
  protected readonly land = computed(() => {
    const row = this.row();
    if (!row) return '';
    const overlays = (row.overlay_matches ?? []).map(match => match.name).filter(Boolean);
    return [translate(classes[row.forest_class] ?? ''), ...overlays].filter(Boolean).join(' · ');
  });
  protected readonly extras = computed(() => {
    const row = this.row();
    if (!row) return [];
    return [
      ...(row.can_assign && !this.unitFirst() ? [{ id: 'assign', label: 'Choose a unit', run: (trigger: HTMLElement) => this.openUnits('assign', trigger) }] : []),
      ...(row.can_transfer ? [{ id: 'transfer', label: 'Hand over', run: (trigger: HTMLElement) => this.openUnits('transfer', trigger) }] : []),
      ...(row.queue === 'unit' ? [
        { id: 'lead', label: row.lead ? 'Change the lead' : 'Choose a lead', run: (trigger: HTMLElement) => this.openLead(trigger) },
        { id: 'support', label: 'Ask for help', run: (trigger: HTMLElement) => this.openUnits('support', trigger) }
      ] : []),
      { id: 'copy', label: 'Copy message', run: () => void this.copyMessage() }
    ];
  });

  constructor() {
    effect(onCleanup => {
      const url = this.url();
      this.version();
      this.failed.set(false);
      const request = this.http.get<AlertRow>(url).subscribe({
        next: row => {
          this.row.set(row);
          this.located.emit(row);
        },
        error: (error: HttpErrorResponse) => {
          if (error.status === 401) this.auth.sessionEnded();
          this.failed.set(true);
        }
      });
      onCleanup(() => request.unsubscribe());
    });
    effect(onCleanup => {
      const url = this.url();
      this.context.set(null);
      this.pass.set(-1);
      const request = this.http.get<CaseContext>(url + '/context').subscribe({
        next: context => {
          this.context.set(context);
          this.pass.set(context.passes.length - 1);
          this.passes.emit(context.passes);
        },
        error: () => this.passes.emit([])
      });
      onCleanup(() => {
        request.unsubscribe();
        this.passes.emit([]);
      });
    });
    let shown = '';
    effect(() => {
      // Each case opens with its heading in focus, so a screen reader hears where it is.
      if (this.row() && shown !== this.id()) {
        shown = this.id();
        afterNextRender(() => this.heading()?.nativeElement.focus({ preventScroll: true }), { injector: this.injector });
      }
    });
  }

  protected reload(): void {
    this.version.update(n => n + 1);
    this.workflow()?.reload();
    this.changed.emit();
  }

  protected openLead(trigger: HTMLElement): void {
    this.trigger = trigger;
    this.unitMode.set(null);
    this.choosingLead.set(true);
    afterNextRender(() => document.getElementById('lead-title')?.focus(), { injector: this.injector });
  }

  protected leadSaved(lead: CaseLead): void {
    this.choosingLead.set(false);
    this.notice.set(translate('{0} leads this case now.', [lead.name]));
    this.reload();
  }

  protected closeChooser(): void {
    this.choosingLead.set(false);
    this.unitMode.set(null);
    this.trigger?.focus();
  }

  protected openUnits(mode: UnitMode, trigger: HTMLElement): void {
    this.trigger = trigger;
    this.choosingLead.set(false);
    this.unitMode.set(mode);
    this.units.set(null);
    this.unit.set('');
    this.reason.set('');
    this.http.get<UnitChoice[]>(this.url() + unitModes[mode].path).subscribe({
      next: units => {
        this.units.set(units);
        const suggested = units.filter(unit => unit.suggested);
        if (suggested.length === 1) {
          this.unit.set(suggested[0].id);
          if (mode === 'assign') this.reason.set(translate('Suggested by the map'));
        }
        afterNextRender(() => document.getElementById('unit-title')?.focus(), { injector: this.injector });
      },
      error: () => { this.units.set([]); this.notice.set(translate('Could not load the units. Try again.')); }
    });
  }

  protected saveUnit(): void {
    const mode = this.unitMode();
    if (!mode || !this.unit() || !this.reason().trim() || this.busy()) return;
    this.busy.set(true);
    this.http.post<{ unitName?: string; unit?: { name: string } }>(this.url() + unitModes[mode].path, { unitId: this.unit(), reason: this.reason().trim() }).subscribe({
      next: receipt => {
        this.busy.set(false);
        this.unitMode.set(null);
        this.notice.set(translate(unitModes[mode].done, [receipt.unitName ?? receipt.unit?.name ?? '']));
        this.reload();
      },
      error: (error: HttpErrorResponse) => {
        this.busy.set(false);
        this.notice.set(typeof error.error?.error === 'string' ? translate(error.error.error) : translate('Not saved. Try again.'));
      }
    });
  }

  protected openReport(key: string): void {
    const reports = this.reports();
    const form = reports?.forms()?.find(item => item.form === key && item.step === this.row()?.status);
    if (reports && form && reports.canFill(form)) reports.fill(form);
  }

  protected async copyMessage(): Promise<void> {
    const row = this.row();
    if (!row) return;
    const text = caseMessage({ id: row.id, place: this.places().map(place => place.name).join(', ') || casePlace(row),
      observedAt: row.observed_at, latitude: row.latitude, longitude: row.longitude,
      next: nextWords(row) }, location.href);
    try {
      await navigator.clipboard.writeText(text);
      this.notice.set(translate('Message copied. Paste it where your team talks.'));
    } catch {
      this.notice.set(translate('Could not copy. Select the case address and copy it.'));
    }
  }

  protected async share(): Promise<void> {
    try {
      await navigator.clipboard.writeText(location.href);
      this.notice.set(translate('Link copied.'));
    } catch {
      this.notice.set(translate('Could not copy. Select the case address and copy it.'));
    }
  }

  protected readonly nowDate = computed(() => new Date(this.now()));
}
