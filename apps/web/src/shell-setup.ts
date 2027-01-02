import { language, translate } from './language';
import { HttpClient } from '@angular/common/http';
import { Component, type TemplateRef, computed, effect, inject, signal, viewChild } from '@angular/core';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCardImports } from '@spartan-ng/helm/card';
import { WEB_CONFIG } from './config';
import { FireDataCard, OptionalLater } from './fire-data';
import { SetupState, SetupWizard, steps } from './setup-wizard';
import { DataState, StateRegion } from './ui/state-region';
import { ShellNavigation } from './shell-navigation';
import { WorkspaceService } from './workspace';
import { workspaceFormat } from './workspace-format';

@Component({
  selector: 'fimra-shell-setup',
  imports: [FireDataCard, HlmButton, HlmCardImports, OptionalLater, SetupWizard, StateRegion],
  host: { class: 'block h-full overflow-auto' },
  template: `
    <ng-template #primary>
      @if (!workspace.setupPending()) {
        <button hlmBtn [disabled]="busy()" (click)="reopen()">{{ msg('Reopen setup') }}</button>
      }
    </ng-template>
    <ng-template #secondary>
      @if (workspace.setupPending()) {
        <button hlmBtn variant="ghost" type="button" (click)="navigation.monitor()">{{ msg('Leave setup for now') }}</button>
      }
    </ng-template>
    @if (workspace.setupPending()) {
      <fimra-setup-wizard (finished)="finished()" />
    } @else {
      <div class="grid max-w-3xl gap-4 px-(--page-gutter) pb-12">
        @if (message()) { <p role="alert">{{ message() }}</p> }
        <fimra-state-region [state]="summaryState()" (retry)="loadSummary()">
          @if (summary(); as state) {
            <section hlmCard aria-labelledby="setup-summary">
              <div hlmCardHeader>
                <h2 hlmCardTitle id="setup-summary">{{ msg('Setup summary') }}</h2>
                <p hlmCardDescription>{{ msg('First-run setup is complete.') }}
                  @if (state.finishedAt; as finishedAt) {
                    {{ msg('Finished') }} <time [attr.datetime]="finishedAt">{{ dateTime(finishedAt) }}</time>.
                  }
                </p>
              </div>
              <div hlmCardContent class="grid gap-4">
                <dl class="setup-facts grid gap-x-6 gap-y-3 sm:grid-cols-[max-content_1fr]">
                  <dt class="text-muted-foreground">{{ msg('Workspace') }}</dt>
                  <dd>{{ state.workspace.name }} · {{ state.mode === 'state' ? msg('State') : msg('National') }}</dd>
                  <dt class="text-muted-foreground">{{ msg('Hierarchy') }}</dt>
                  <dd>
                    @for (level of state.levels; track level.slug; let last = $last) {
                      <span class="whitespace-nowrap">{{ levelName(level.labels) }} ({{ format.number(level.units) }})</span>@if (!last) { <span aria-hidden="true"> › </span> }
                    } @empty { {{ msg('None') }} }
                  </dd>
                  <dt class="text-muted-foreground">{{ msg('Units') }}</dt>
                  <dd>{{ unitCount(state) ? format.number(unitCount(state)) : msg('The whole state is one unit') }}</dd>
                  @if (skipped(state); as names) {
                    <dt class="text-muted-foreground">{{ msg('Skipped steps') }}</dt>
                    <dd>{{ names }}</dd>
                  }
                </dl>
                <p class="text-muted-foreground">{{ msg('Reopen setup to change these settings.') }}</p>
              </div>
            </section>
            <fimra-fire-data-card />
            <fimra-optional-later [firms]="state.firms" [emailEnabled]="state.emailEnabled"
              (open)="navigation.go($any($event))" (saved)="loadSummary()" />
          }
        </fimra-state-region>
      </div>
    }
  `
})
export class SetupScreen {
  protected readonly msg = translate;
  readonly pagePrimary = viewChild<TemplateRef<unknown>>('primary');
  readonly pageSecondary = viewChild<TemplateRef<unknown>>('secondary');
  readonly workspace = inject(WorkspaceService);
  readonly navigation = inject(ShellNavigation);
  private readonly http = inject(HttpClient);
  private readonly base = inject(WEB_CONFIG).apiBaseUrl.replace(/\/$/, '');
  readonly busy = signal(false);
  readonly message = signal('');
  readonly summary = signal<SetupState | null>(null);
  readonly summaryState = signal<DataState>({ kind: 'loading', heading: 'Loading setup' });
  protected readonly format = workspaceFormat;
  protected readonly setupSteps = steps.filter(item => item.key !== 'finish');
  protected readonly dateTime = (value: string) => workspaceFormat.dateTime(new Date(value));
  protected readonly unitCount = (state: SetupState) => state.levels.slice(1).reduce((total, level) => total + level.units, 0);
  protected readonly skipped = (state: SetupState) => this.setupSteps
    .filter(item => state.steps[item.key]?.status === 'skipped').map(item => translate(item.label)).join(', ');
  private readonly slug = computed(() => this.workspace.setupPending() ? '' : this.workspace.current()?.slug ?? '');

  constructor() {
    effect(() => { if (this.slug()) this.loadSummary(); });
  }

  levelName(labels: Record<string, string>): string {
    return labels[language()] || labels['en'] || Object.values(labels)[0] || '';
  }

  loadSummary(): void {
    const slug = this.slug();
    if (!slug) return;
    if (!this.summary()) this.summaryState.set({ kind: 'loading', heading: translate('Loading setup') });
    this.http.get<SetupState>(this.base + '/api/v1/workspaces/' + encodeURIComponent(slug) + '/setup').subscribe({
      next: state => { this.summary.set(state); this.summaryState.set({ kind: 'ready' }); },
      error: () => this.summaryState.set({ kind: 'error', heading: 'Could not load setup.', keepContent: !!this.summary() })
    });
  }

  reopen(): void {
    const slug = this.workspace.current()?.slug;
    if (!slug || this.busy()) return;
    this.busy.set(true);
    this.message.set('');
    this.http.post(this.base + '/api/v1/workspaces/' + encodeURIComponent(slug) + '/setup/reopen', {}).subscribe({
      next: () => { this.busy.set(false); this.workspace.reload(); },
      error: () => { this.busy.set(false); this.message.set('Setup could not reopen. Try again.'); }
    });
  }

  finished(): void {
    this.navigation.monitor();
    this.workspace.reload();
  }
}
