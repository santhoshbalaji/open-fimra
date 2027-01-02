import { translate } from './language';
import { HlmInputImports } from '@spartan-ng/helm/input';
import { HlmTextareaImports } from '@spartan-ng/helm/textarea';
import { HlmFieldImports } from '@spartan-ng/helm/field';
import { HlmDropdownMenuImports } from '@spartan-ng/helm/dropdown-menu';
import { HlmCheckboxImports } from '@spartan-ng/helm/checkbox';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { Timeline, type TimelineEvent } from './ui/timeline';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { afterNextRender, Component, computed, DestroyRef, effect, ElementRef, inject, Injector, input, output, signal, viewChild } from '@angular/core';
import { RouterLink, type UrlTree } from '@angular/router';
import { ConfirmDialog } from './ui/confirm-dialog';
import { StateRegion, type DataState } from './ui/state-region';
import { LiveStatus } from './ui/live-status';
import { restoreOverlayFocus } from './ui/overlay-focus';
import { workspaceFormat } from './workspace-format';
import { firstValueFrom } from 'rxjs';
import { Icon } from './ui/icon';
import { actionWords, dueWords } from './work/work';

const milestones = new Set(['acknowledged', 'assigned', 'reached_site', 'flash_update', 'controlled', 'extinguished', 'watch', 'reopened', 'closed', 'intake', 'merge', 'split']);

interface Move { step: string; label: string; location_required: boolean; can_override: boolean; terminal: boolean; extended?: boolean; missingReports?: string[] }
export interface WorkflowEntry {
  step: string; label: string; at: string; actor: string | null; note: string; reason: string;
  actualAt?: string | null; estimatedAt?: string | null; syncedAt?: string | null;
  response?: { status: string; estimatedExtent?: string; threats?: string; helpNeeded?: string; nextContact?: string } | null;
  alertId?: string | null; relatedIncidentId?: string | null;
  latitude: number | null; longitude: number | null; reportPending: boolean;
  /** Incident entries: how many of the member alerts you can see moved with this step. */
  alertsMoved?: number;
  /** Alert entries: the incident whose step moved this alert. */
  incidentId?: string | null;
}
interface History { entries: WorkflowEntry[] | null; moves: Move[]; mergedInto?: string | null; canManageMembers?: boolean }
const unchangedReasons = {
  case_only: 'This action applies to the incident only.',
  already_at_step: 'Already at this step.',
  closed: 'Already closed.',
  different_step: 'This move is unavailable from the case’s current step.',
  role: 'Your role cannot make this move on this case.',
  report_required: 'A required report is missing.'
};
interface MemberOutcome {
  alertId: string;
  fromLabel: string;
  reason: keyof typeof unchangedReasons | 'transition_allowed';
}
interface IncidentImpact { alerts: MemberOutcome[] }
interface IncidentReceipt extends IncidentImpact { alertsMoved: number }

@Component({
  selector: 'fimra-workflow',
  imports: [HlmButtonImports, HlmCheckboxImports, HlmDropdownMenuImports, HlmFieldImports, HlmInputImports, HlmTextareaImports, RouterLink, StateRegion, Timeline, LiveStatus, Icon],
  templateUrl: './workflow.html'
})
export class Workflow {
  protected readonly msg = translate;
  readonly url = input.required<string>();
  readonly stepTime = input.required<string>();
  readonly now = input<number>();
  /** What the workflow belongs to, for its wording. */
  readonly subject = input<'alert' | 'incident'>('alert');
  /** Display word for the subject: alerts are called cases in the app's wording. */
  readonly subjectLabel = computed(() => this.subject() === 'incident' ? 'incident' : 'case');
  readonly refresh = input(0);
  readonly incidentLink = input<(id: string) => UrlTree>();
  readonly alertLink = input<(id: string) => UrlTree>();
  /** When the case is due. Shown always, not only when late. */
  readonly dueAt = input<string | null | undefined>(null);
  readonly timelineShown = input(true);
  /** Less common actions of the page, kept in the More menu. */
  readonly extras = input<{ id: string; label: string; run: (trigger: HTMLElement) => void }[]>([]);
  /** What must happen before any step, such as choosing a unit. It takes the main button. */
  readonly first = input<{ label: string; run: (trigger: HTMLElement) => void } | null>(null);
  /** A case's lead is chosen from the duty list, not typed. */
  readonly leadRequested = output<HTMLElement>();
  readonly changed = output<void>();
  readonly reportNeeded = output<string>();
  readonly history = signal<History | null>(null);
  protected readonly steps = computed(() => this.history()?.moves.filter(move => !move.terminal) ?? []);
  protected readonly outcomes = computed(() => this.history()?.moves.filter(move => move.terminal) ?? []);
  private readonly chosen = signal<string | null>(null);
  protected readonly move = computed(() => this.history()?.moves.find(move => move.step === this.chosen()));
  protected readonly pendingReport = computed(() => this.move()?.missingReports?.[0]);
  protected readonly busy = signal(false);
  protected readonly result = signal('');
  protected readonly preview = signal<IncidentImpact | 'error' | null>(null);
  protected readonly previewNotice = computed(() => {
    const preview = this.preview();
    if (!preview) return translate('Checking member cases…');
    if (preview === 'error') return translate('Could not check member cases.');
    const moving = preview.alerts.filter(alert => alert.reason === 'transition_allowed').length;
    return translate('{0} will move. {1} will stay at their current steps.', [moving, preview.alerts.length - moving]);
  });
  protected readonly receipt = signal<IncidentReceipt | null>(null);
  protected readonly unchangedReasons = unchangedReasons;
  private readonly previewAttempt = signal(0);
  protected readonly loadError = signal(false);
  protected readonly loading = signal(true);
  protected readonly historyState = computed<DataState>(() => {
    const incident = this.subject() === 'incident';
    if (this.loadError()) return { kind: 'error', keepContent: !!this.history(),
      heading: incident ? translate('Could not load incident actions and history') : translate('Could not load the case timeline') };
    if (this.loading() && !this.history()) return { kind: 'loading',
      heading: incident ? translate('Loading incident actions and history') : translate('Loading case timeline') };
    return { kind: 'ready' };
  });
  protected readonly exception = signal(false);
  private readonly version = signal(0);
  protected readonly formTitle = viewChild<ElementRef<HTMLElement>>('formTitle');
  private readonly resultTarget = viewChild<ElementRef<HTMLElement>>('resultTarget');
  private readonly http = inject(HttpClient);
  private readonly lifetime = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly confirm = inject(ConfirmDialog);
  private trigger?: HTMLElement;
  protected readonly nowDate = computed(() => new Date(this.now() ?? Date.now()));
  protected readonly actionWords = actionWords;
  protected readonly dueText = computed(() => this.history()?.moves.length ? dueWords(this.dueAt(), this.nowDate().getTime()) : null);
  readonly timeline = computed<TimelineEvent[]>(() => {
    const incident = this.subject() === 'incident';
    const displayTime = (time: string) => workspaceFormat.dateTime(new Date(time));
    return (this.history()?.entries ?? []).map((entry, index, all) => ({
      id: `${entry.at}/${index}`,
      title: translate(entry.label),
      at: new Date(entry.actualAt || (entry.step !== 'team_sent' && entry.estimatedAt) || entry.at),
      link: entry.relatedIncidentId ? this.incidentLink()?.(entry.relatedIncidentId) :
        entry.alertId ? this.alertLink()?.(entry.alertId) : undefined,
      milestone: index === 0 || index === all.length - 1 || milestones.has(entry.step) || (entry.step === 'team_sent' && !!entry.estimatedAt),
      detail: [
        entry.actor || translate('Recorded automatically'),
        incident && entry.latitude != null && `${entry.latitude}, ${entry.longitude}`,
        entry.note,
        entry.reason && (entry.step === 'reopened' ? translate('Reopening reason: {0}', [entry.reason]) :
          translate('Location exception: {0}', [entry.reason])),
        entry.actualAt && translate('Actual time: {0}', [displayTime(entry.actualAt)]),
        entry.estimatedAt && (entry.step === 'team_sent' ? translate('Estimated arrival: {0}', [displayTime(entry.estimatedAt)]) :
          translate('Estimated time: {0}', [displayTime(entry.estimatedAt)])),
        (entry.actualAt || entry.estimatedAt) && entry.syncedAt && translate('Synced at: {0}', [displayTime(entry.syncedAt)]),
        entry.response?.status && translate('Fire status: {0}', [entry.response.status]),
        entry.response?.estimatedExtent && translate('Estimated extent: {0}', [entry.response.estimatedExtent]),
        entry.response?.threats && translate('Threats: {0}', [entry.response.threats]),
        entry.response?.helpNeeded && translate('Help needed: {0}', [entry.response.helpNeeded]),
        entry.response?.nextContact && translate('Next contact: {0}', [displayTime(entry.response.nextContact)]),
        entry.alertId && translate('Case #{0}', [entry.alertId]),
        entry.relatedIncidentId && translate('Incident #{0}', [entry.relatedIncidentId]),
        entry.reportPending && translate('Waiting for a report'),
        entry.alertsMoved ? translate('Moved {0} {1}', [workspaceFormat.number(entry.alertsMoved), translate(entry.alertsMoved === 1 ? 'case' : 'cases')]) : '',
        entry.incidentId && translate('Recorded on incident #{0}', [entry.incidentId])
      ].filter(Boolean).join('\n')
    })).reverse();
  });

  constructor() {
    let previousUrl = '';
    effect(cleanup => {
      const url = this.url();
      this.stepTime();
      this.refresh();
      this.version();
      if (previousUrl !== url) {
        this.history.set(null);
        this.chosen.set(null);
        this.result.set('');
        this.receipt.set(null);
        this.trigger = undefined;
        previousUrl = url;
      }
      this.loading.set(true);
      this.loadError.set(false);
      const sub = this.http.get<History>(url + '/history').subscribe({
        next: history => {
          this.history.set(history);
          this.loading.set(false);
        },
        error: () => {
          this.loading.set(false);
          this.loadError.set(true);
        }
      });
      cleanup(() => sub.unsubscribe());
    });
    effect(cleanup => {
      const step = this.chosen();
      const url = this.url();
      this.previewAttempt();
      this.preview.set(null);
      if (this.subject() !== 'incident' || !step) return;
      const sub = this.http.get<IncidentImpact>(url + '/history', { params: { preview: step } }).subscribe({
        next: impact => this.preview.set(impact),
        error: () => this.preview.set('error')
      });
      cleanup(() => sub.unsubscribe());
    });
  }

  reload(): void {
    this.version.update(n => n + 1);
  }

  protected retryPreview(): void {
    this.previewAttempt.update(n => n + 1);
    afterNextRender(() => this.formTitle()?.nativeElement.focus(), { injector: this.injector });
  }

  protected start(move: Move, trigger: HTMLElement): void {
    if (this.subject() === 'alert' && move.step === 'assigned') this.leadRequested.emit(trigger);
    else this.choose(move, trigger);
  }

  protected choose(move: Move, trigger: HTMLElement): void {
    if (this.busy()) return;
    this.trigger = trigger;
    if (this.chosen() !== move.step) {
      this.formTitle()?.nativeElement.closest('form')?.reset();
      this.preview.set(null);
      this.receipt.set(null);
      this.result.set(move.location_required && !move.missingReports?.length ? translate('Location required for this step.') : '');
      this.exception.set(false);
      this.chosen.set(move.step);
    }
    afterNextRender(() => this.formTitle()?.nativeElement.focus(), { injector: this.injector });
  }

  protected cancel(event?: Event): void {
    event?.stopPropagation();
    if (this.busy()) return;
    this.chosen.set(null);
    this.result.set('');
    afterNextRender(() => restoreOverlayFocus(this.trigger ?? null, this.resultTarget()?.nativeElement), { injector: this.injector });
  }

  protected async save(form: HTMLFormElement, note: string, reason: string, submit: HTMLElement): Promise<void> {
    const move = this.move();
    if (!move || this.busy() || this.loading() || this.loadError() || this.pendingReport()) return;
    const preview = this.preview();
    const incident = this.subject() === 'incident';
    if (incident && (!preview || preview === 'error')) return;
    const url = this.url();
    const current = () => !this.lifetime.destroyed && this.url() === url;
    const exception = this.exception();
    const fields = new FormData(form);
    const text = (key: string) => String(fields.get(key) ?? '').trim();
    const date = (key: string) => text(key) ? new Date(text(key)).toISOString() : undefined;
    const actualAt = date('actualAt');
    const estimatedAt = date('estimatedAt');
    const response = text('status') ? { status: text('status'), estimatedExtent: text('estimatedExtent'),
      threats: text('threats'), helpNeeded: text('helpNeeded'), nextContact: date('nextContact') } : undefined;
    this.busy.set(true);
    try {
      if (move.terminal && !await this.confirm.open({
        heading: translate('Confirm ') + translate(move.label),
        detail: translate('This ends the workflow for this ') + this.subjectLabel() + '.',
        confirmLabel: translate('Confirm ') + translate(move.label),
        destructive: true,
        trigger: submit
      })) return;
      if (!current()) return;

      let location;
      if (move.location_required && !exception) {
        this.result.set(translate('Getting your location…'));
        try {
          const position = await new Promise<GeolocationPosition>((resolve, reject) =>
            navigator.geolocation ? navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 15000 })
              : reject(new Error(translate('Location is unavailable.'))));
          location = { latitude: position.coords.latitude, longitude: position.coords.longitude };
        } catch (problem) {
          if (current()) this.result.set((problem as GeolocationPositionError)?.code === 1
            ? translate('Location permission denied. Allow location access and try again.')
            : translate('Location required. Your browser could not get your location. Try again.'));
          return;
        }
      }
      if (!current()) return;
      this.result.set(translate('Saving ') + translate(move.label) + '…');
      const receipt = await firstValueFrom(this.http.post<IncidentReceipt>(url + '/steps', { step: move.step, note, location,
        reason: exception || move.step === 'reopened' ? reason.trim() : '', actualAt, estimatedAt, response, clientId: crypto.randomUUID() }));
      if (!current()) return;
      this.chosen.set(null);
      if (incident) this.receipt.set(receipt);
      this.result.set(translate('Saved: ') + translate(move.label) + '.');
      this.reload();
      this.changed.emit();
      this.focusResult();
    } catch (error) {
      if (!current()) return;
      const reason = error instanceof HttpErrorResponse && typeof error.error?.error === 'string' ? error.error.error :
        translate('Check the timeline before trying again.');
      this.result.set(error instanceof HttpErrorResponse && error.status === 403 ?
        translate('Permission denied. ') + translate(reason) : translate('Step not saved. ') + translate(reason));
      if (error instanceof HttpErrorResponse && (error.status === 409 || error.status === 422)) {
        this.reload();
        if (error.status === 409) {
          this.chosen.set(null);
          this.focusResult();
        }
      }
    } finally {
      this.busy.set(false);
    }
  }

  private focusResult(): void {
    afterNextRender(() => this.resultTarget()?.nativeElement.focus(), { injector: this.injector });
  }
}
