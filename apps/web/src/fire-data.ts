import { translate } from './language';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCardImports } from '@spartan-ng/helm/card';
import { HlmInput } from '@spartan-ng/helm/input';
import { WEB_CONFIG } from './config';
import { Icon } from './ui/icon';
import { WorkspaceService } from './workspace';
import { FireDataStatus, fireDataUrl, when } from './fire-data-note';

/** Settings → Setup: fire data from fimra.cloud, with its one switch. */
@Component({
  selector: 'fimra-fire-data-card',
  imports: [HlmButton, HlmCardImports, Icon],
  template: `
    <section hlmCard aria-labelledby="fire-data-heading">
      <div hlmCardHeader>
        <h2 hlmCardTitle id="fire-data-heading">{{ msg('Fire data from fimra.cloud') }}</h2>
        <p hlmCardDescription>{{ msg('Possible fires from the public Fire Map reach this workspace with no key or setting.') }}</p>
      </div>
      <div hlmCardContent class="grid gap-3">
        @if (error()) { <p role="alert" class="text-danger">{{ msg(error()) }}</p> }
        @if (status(); as data) {
          @if (!data.available) {
            <p>{{ msg('This server is set up without fimra.cloud data. Its own sources are used.') }}</p>
          } @else {
            <dl class="grid gap-x-6 gap-y-2 sm:grid-cols-[max-content_1fr]">
              <dt class="text-muted-foreground">{{ msg('Status') }}</dt>
              <dd>{{ data.on ? msg('On') : msg('Off') }}</dd>
              @if (data.on) {
                <dt class="text-muted-foreground">{{ msg('Newest data') }}</dt>
                <dd>{{ data.newestAt ? when(data.newestAt) : msg('None yet') }}</dd>
                <dt class="text-muted-foreground">{{ msg('Last checked') }}</dt>
                <dd>{{ data.checkedAt ? when(data.checkedAt) : msg('Not yet') }}</dd>
              }
            </dl>
            @if (data.on && data.late) {
              <p class="flex items-start gap-2 rounded-control border border-border border-s-4 border-s-foreground px-3 py-2 font-semibold">
                <svg fimraIcon="clock" aria-hidden="true" class="mt-0.5 size-4 shrink-0"></svg>
                {{ msg('The data is more than {0} minutes old. If a NASA key of your own is saved, its data still arrives.', [data.lateAfterMinutes]) }}
              </p>
            }
            @if (data.canChange) {
              <p class="text-muted-foreground">{{ data.on ? msg('Turn it off only for an office without internet. Then no request goes to fimra.cloud, and only your own sources are used.') : msg('Off: no request goes to fimra.cloud. Only your own sources are used.') }}</p>
              <button type="button" hlmBtn class="justify-self-start" [variant]="data.on ? 'outline' : 'default'" [busy]="busy()" (click)="toggle(!data.on)">
                {{ data.on ? msg('Turn off fire data from fimra.cloud') : msg('Turn on fire data from fimra.cloud') }}
              </button>
            }
          }
        }
      </div>
    </section>
  `
})
export class FireDataCard {
  protected readonly msg = translate;
  protected readonly when = when;
  private readonly http = inject(HttpClient);
  private readonly config = inject(WEB_CONFIG);
  private readonly workspace = inject(WorkspaceService);
  readonly status = signal<FireDataStatus | null>(null);
  readonly busy = signal(false);
  readonly error = signal('');
  private readonly url = computed(() => {
    const slug = this.workspace.current()?.slug;
    return slug ? fireDataUrl(this.config, slug) : '';
  });

  constructor() {
    effect(onCleanup => {
      const url = this.url();
      if (!url) return;
      const request = this.http.get<FireDataStatus>(url).subscribe({
        next: status => this.status.set(status),
        error: () => this.error.set('Could not read the fire data status.')
      });
      onCleanup(() => request.unsubscribe());
    });
  }

  async toggle(on: boolean): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      this.status.set(await firstValueFrom(this.http.put<FireDataStatus>(this.url(), { on })));
    } catch (error) {
      this.error.set(error instanceof HttpErrorResponse && typeof error.error?.error === 'string' ? error.error.error : 'Could not change the setting.');
    } finally {
      this.busy.set(false);
    }
  }
}

/** Settings → Setup: what a department can add later, none of it needed to start. */
@Component({
  selector: 'fimra-optional-later',
  imports: [HlmButton, HlmCardImports, HlmInput],
  template: `
    <section hlmCard aria-labelledby="optional-heading">
      <div hlmCardHeader>
        <h2 hlmCardTitle id="optional-heading">{{ msg('Optional, later') }}</h2>
        <p hlmCardDescription>{{ msg('None of these is needed to receive possible fires.') }}</p>
      </div>
      <div hlmCardContent class="grid gap-4">
        <div class="grid gap-1">
          <h3 class="font-semibold">{{ msg('Map files') }}</h3>
          <p class="text-muted-foreground">{{ msg('Your own boundaries and tree cover map make cases follow your lines. Units from the list keep their people and cases.') }}</p>
          <button type="button" hlmBtn variant="outline" class="justify-self-start" (click)="open.emit('/settings/layers')">{{ msg('Open Layers') }}</button>
        </div>
        <div class="grid gap-1">
          <h3 class="font-semibold">{{ msg('NASA map key') }}</h3>
          <p class="text-muted-foreground">
            @switch (firms().source) {
              @case ('settings') { {{ msg('A key is saved') }}@if (firms().hint) {{{ msg(', ending in {0}', [firms().hint]) }}}. }
              @case ('environment') { {{ msg('This server uses the key in its FIMRA_FIRMS_MAP_KEY setting.') }} }
              @default { {{ msg('A key of your own brings NASA data directly when fimra.cloud is late or off.') }} }
            }
          </p>
          @if (firms().encryption) {
            <form class="flex flex-wrap items-end gap-2" (submit)="$event.preventDefault(); saveKey(keyInput)">
              <label class="grid min-w-0 flex-[1_1_240px] gap-1">{{ msg('Map key') }}
                <input hlmInput #keyInput type="password" autocomplete="off" spellcheck="false" maxlength="64" required pattern="[A-Za-z0-9]{16,64}" class="font-mono">
              </label>
              <button type="submit" hlmBtn variant="outline" [busy]="busy()">{{ msg('Save and test') }}</button>
            </form>
          }
          @if (keyResult()) { <p role="status">{{ keyResult() }}</p> }
        </div>
        <div class="grid gap-1">
          <h3 class="font-semibold">{{ msg('Email') }}</h3>
          <p class="text-muted-foreground">{{ emailEnabled() ? msg('Email is on. Invitations and notices can go by email.') : msg('Email is off. Nothing needs it: people get a user ID and a first password.') }}</p>
        </div>
        <div class="grid gap-1">
          <h3 class="font-semibold">{{ msg('GIS link') }}</h3>
          <p class="text-muted-foreground">{{ msg('Show cases in QGIS or ArcGIS with a read-only link.') }}</p>
          <button type="button" hlmBtn variant="outline" class="justify-self-start" (click)="open.emit('/settings/gis')">{{ msg('Open GIS link') }}</button>
        </div>
      </div>
    </section>
  `
})
export class OptionalLater {
  protected readonly msg = translate;
  private readonly http = inject(HttpClient);
  private readonly config = inject(WEB_CONFIG);
  private readonly workspace = inject(WorkspaceService);
  readonly firms = input.required<{ source: 'settings' | 'environment' | 'none'; hint?: string; encryption: boolean }>();
  readonly emailEnabled = input(false);
  readonly open = output<string>();
  readonly saved = output<void>();
  readonly busy = signal(false);
  readonly keyResult = signal('');

  async saveKey(field: HTMLInputElement): Promise<void> {
    const mapKey = field.value.trim();
    const slug = this.workspace.current()?.slug;
    if (!mapKey || !slug || this.busy()) return;
    const base = this.config.apiBaseUrl.replace(/\/$/, '') + '/api/v1/workspaces/' + encodeURIComponent(slug) + '/settings/firms';
    this.busy.set(true);
    this.keyResult.set('');
    try {
      await firstValueFrom(this.http.put(base, { mapKey }));
      // Never keep the key in the page after saving it.
      field.value = '';
      const test = await firstValueFrom(this.http.post<{ ok: boolean; message: string }>(base + '/test', {}));
      this.keyResult.set(test.message);
      this.saved.emit();
    } catch (error) {
      this.keyResult.set(error instanceof HttpErrorResponse && typeof error.error?.error === 'string' ? error.error.error : translate('Could not save the key.'));
    } finally {
      this.busy.set(false);
    }
  }
}
