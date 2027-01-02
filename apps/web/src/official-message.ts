import { translate } from './language';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, computed, effect, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCardImports } from '@spartan-ng/helm/card';
import { HlmInput } from '@spartan-ng/helm/input';
import { AuthService } from './auth';
import { WEB_CONFIG } from './config';
import { ShellNavigation } from './shell-navigation';
import { DataState, StateRegion } from './ui/state-region';
import { WorkspaceService } from './workspace';

interface MessageForm { sources: { id: string; label: string }[]; districts: string[] }
interface Saved { alertId: string; incidentId: string; joined: boolean; source: string; number: string }

/**
 * An officer types in a fire message from the Forest Survey of India with its
 * number. It opens a case, or joins the case of the same fire. Nothing here
 * is a live link to FSI.
 */
@Component({
  selector: 'fimra-official-message',
  imports: [HlmButton, HlmCardImports, HlmInput, StateRegion],
  host: { class: 'block min-w-0' },
  template: `
    <div class="grid max-w-3xl gap-4 px-(--page-gutter) pb-12">
      @if (form(); as choices) {
        <section hlmCard aria-labelledby="official-heading">
          <div hlmCardHeader>
            <h2 hlmCardTitle id="official-heading">{{ msg('Add an official message') }}</h2>
            <p hlmCardDescription>{{ msg('Type in a fire message you received, with its number. It opens a case, or joins the case of the same fire. The case shows who sent it and its number.') }}</p>
          </div>
          <form hlmCardContent class="grid gap-3" (submit)="save($event)">
            <div class="grid min-w-0 gap-3 sm:grid-cols-2">
              <label class="grid min-w-0 content-start gap-1">{{ msg('Sent by') }}
                <select hlmInput name="source" required>
                  @for (source of choices.sources; track source.id) { <option [value]="source.id">{{ msg(source.label) }}</option> }
                </select>
              </label>
              <label class="grid min-w-0 content-start gap-1">{{ msg('Message number') }}
                <input hlmInput name="number" required maxlength="80" autocomplete="off" spellcheck="false">
              </label>
              <label class="grid min-w-0 content-start gap-1">{{ msg('Time of the fire in the message') }}
                <input hlmInput name="receivedAt" type="datetime-local" required [max]="now">
              </label>
              <label class="grid min-w-0 content-start gap-1">{{ msg('District') }}
                <select hlmInput name="district" [required]="!!choices.districts.length">
                  <option value="">{{ choices.districts.length ? msg('Choose the district') : msg('Not listed') }}</option>
                  @for (district of choices.districts; track district) { <option [value]="district">{{ district }}</option> }
                </select>
              </label>
              <label class="grid min-w-0 content-start gap-1">{{ msg('Latitude') }}
                <input hlmInput name="latitude" type="number" step="any" min="-90" max="90" required inputmode="decimal">
              </label>
              <label class="grid min-w-0 content-start gap-1">{{ msg('Longitude') }}
                <input hlmInput name="longitude" type="number" step="any" min="-180" max="180" required inputmode="decimal">
              </label>
            </div>
            <label class="grid min-w-0 gap-1">{{ msg('Place named in the message (optional)') }}
              <input hlmInput name="place" maxlength="200" autocomplete="off">
            </label>
            @if (error()) { <p role="alert" class="text-danger">{{ msg(error()) }}</p> }
            <button class="justify-self-start" type="submit" hlmBtn [busy]="busy()">{{ msg('Add the message') }}</button>
          </form>
        </section>
        @if (saved(); as result) {
          <section hlmCard aria-labelledby="official-saved" role="status">
            <div hlmCardHeader>
              <h2 hlmCardTitle id="official-saved">{{ result.joined ? msg('Joined case #{0}', [result.alertId]) : msg('Case #{0} opened', [result.alertId]) }}</h2>
              <p hlmCardDescription>{{ msg('{0} message {1}', [msg(result.source), result.number]) }}</p>
            </div>
            <div hlmCardContent>
              <button type="button" hlmBtn variant="outline" (click)="openCase(result)">{{ msg('Open the case') }}</button>
            </div>
          </section>
        }
      } @else {
        <fimra-state-region [state]="loadState()" (retry)="retry()" />
      }
    </div>
  `
})
export class OfficialMessage {
  protected readonly msg = translate;
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  private readonly config = inject(WEB_CONFIG);
  private readonly workspace = inject(WorkspaceService);
  private readonly navigation = inject(ShellNavigation);
  private readonly revision = signal(0);
  private readonly endpoint = computed(() => {
    const slug = this.workspace.current()?.slug;
    return slug ? this.config.apiBaseUrl.replace(/\/$/, '') + '/api/v1/workspaces/' + encodeURIComponent(slug) + '/official-messages' : '';
  });
  readonly form = signal<MessageForm | null>(null);
  readonly loadState = signal<DataState>({ kind: 'loading', heading: 'Loading the form' });
  readonly saved = signal<Saved | null>(null);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly now = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

  constructor() {
    effect(onCleanup => {
      const url = this.endpoint();
      this.revision();
      if (!url) return;
      const request = this.http.get<MessageForm>(url).subscribe({
        next: form => { this.form.set(form); this.loadState.set({ kind: 'ready' }); },
        error: (error: HttpErrorResponse) => this.loadState.set(error.status === 403 ?
          { kind: 'forbidden', detail: this.message(error, '') } : { kind: 'error', heading: translate('Could not load the form') })
      });
      onCleanup(() => request.unsubscribe());
    });
  }

  retry(): void {
    this.revision.update(value => value + 1);
  }

  async save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const element = event.currentTarget as HTMLFormElement;
    if (this.busy() || !element.reportValidity()) return;
    const data = new FormData(element);
    const body = {
      source: String(data.get('source')), number: String(data.get('number')).trim(),
      receivedAt: new Date(String(data.get('receivedAt'))).toISOString(),
      latitude: Number(data.get('latitude')), longitude: Number(data.get('longitude')),
      district: String(data.get('district') ?? ''), place: String(data.get('place') ?? '').trim()
    };
    this.busy.set(true);
    this.error.set('');
    try {
      this.saved.set(await firstValueFrom(this.http.post<Saved>(this.endpoint(), body)));
      element.reset();
    } catch (error) {
      this.error.set(error instanceof HttpErrorResponse ? this.message(error, 'Could not add the message.') : 'Could not add the message.');
    } finally {
      this.busy.set(false);
    }
  }

  openCase(result: Saved): void {
    this.navigation.go('/cases', { alert: result.alertId });
  }

  private message(error: HttpErrorResponse, fallback: string): string {
    if (error.status === 401) this.auth.sessionEnded();
    return typeof error.error?.error === 'string' && error.error.error || fallback;
  }
}
