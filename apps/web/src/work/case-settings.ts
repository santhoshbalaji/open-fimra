import { HttpClient } from '@angular/common/http';
import { Component, computed, effect, inject, signal } from '@angular/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { WEB_CONFIG } from '../config';
import { translate } from '../language';
import { LiveStatus } from '../ui/live-status';
import { WorkspaceService } from '../workspace';

interface CaseSettingsValue { newCasesTo: 'range' | 'division'; outsidePictures: boolean }

/** Who accepts new cases, and whether the map may show pictures from outside services. */
@Component({
  selector: 'fimra-case-settings',
  imports: [HlmButtonImports, LiveStatus],
  template: `
    @if (value(); as current) {
      <form class="grid gap-3 rounded-control border border-border p-4" (submit)="$event.preventDefault(); save()">
        <fieldset class="grid gap-2">
          <legend class="font-semibold">{{ msg('New cases go to') }}</legend>
          <p class="text-text-secondary">{{ msg('This decides whose Due now shows a new case first and who gets the notice. The division can always take or pass on a case.') }}</p>
          <label class="flex items-center gap-2"><input type="radio" name="accept" [checked]="current.newCasesTo === 'range'" (change)="set({ newCasesTo: 'range' })" />{{ msg('The range') }}</label>
          <label class="flex items-center gap-2"><input type="radio" name="accept" [checked]="current.newCasesTo === 'division'" (change)="set({ newCasesTo: 'division' })" />{{ msg('The division') }}</label>
        </fieldset>
        <label class="flex items-center gap-2"><input type="checkbox" [checked]="current.outsidePictures" (change)="set({ outsidePictures: $any($event.target).checked })" />
          {{ msg('Show satellite pictures from NASA and Microsoft on the map') }}</label>
        <p class="text-text-secondary">{{ msg('When this is off, the map uses the plain background and asks no outside service for pictures.') }}</p>
        <button hlmBtn type="submit" class="justify-self-start" [busy]="saving()" [disabled]="saving()">{{ msg('Save case settings') }}</button>
        <fimra-live-status [message]="message()" />
      </form>
    }`
})
export class CaseSettings {
  protected readonly msg = translate;
  private readonly http = inject(HttpClient);
  private readonly workspace = inject(WorkspaceService);
  private readonly base = inject(WEB_CONFIG).apiBaseUrl.replace(/\/$/, '');
  private readonly url = computed(() => {
    const current = this.workspace.current();
    return current ? this.base + '/api/v1/workspaces/' + encodeURIComponent(current.slug) + '/settings/cases' : '';
  });
  protected readonly value = signal<CaseSettingsValue | null>(null);
  protected readonly saving = signal(false);
  protected readonly message = signal('');

  constructor() {
    effect(onCleanup => {
      const url = this.url();
      if (!url) return;
      const request = this.http.get<CaseSettingsValue>(url).subscribe({
        next: value => this.value.set(value),
        error: () => this.message.set(translate('Could not load the case settings.'))
      });
      onCleanup(() => request.unsubscribe());
    });
  }

  protected set(change: Partial<CaseSettingsValue>): void {
    this.value.update(value => value && { ...value, ...change });
  }

  protected save(): void {
    const value = this.value();
    if (!value || this.saving()) return;
    this.saving.set(true);
    this.http.put<CaseSettingsValue>(this.url(), value).subscribe({
      next: saved => {
        this.saving.set(false);
        this.value.set(saved);
        this.message.set(translate('Case settings saved.'));
      },
      error: () => {
        this.saving.set(false);
        this.message.set(translate('Case settings not saved. Try again.'));
      }
    });
  }
}
