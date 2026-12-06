import { HttpClient } from '@angular/common/http';
import { Component, DestroyRef, effect, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { HlmButton } from '@spartan-ng/helm/button';
import { finalize } from 'rxjs';
import { translate } from './language';
import { LiveStatus } from './ui/live-status';

interface Sharing { enabled: boolean; managed_elsewhere: boolean }

@Component({
  selector: 'fimra-outcome-sharing-settings',
  imports: [HlmButton, LiveStatus],
  template: `
    <section class="grid gap-2 border-t border-divider pt-4" aria-labelledby="outcome-sharing">
      <h2 id="outcome-sharing" class="text-base font-semibold">{{ msg('Public outcome sharing') }}</h2>
      <p>{{ msg('Allow supervising officers to share a ground outcome, verification date and optional burned-area class for confirmed Fire Map links.') }}</p>
      @if (sharing()?.managed_elsewhere) {
        <p>{{ msg('Another workspace manages this installation’s sharing setting.') }}</p>
      } @else if (sharing(); as status) {
        <p>{{ msg(status.enabled ? 'Sharing is enabled. Turning it off withdraws all shared outcomes from the next feed.' : 'Sharing is off.') }}</p>
        <button hlmBtn type="button" variant="outline" class="justify-self-start" [busy]="saving()"
          (click)="save(!status.enabled)">
          {{ msg(status.enabled ? 'Turn off public outcome sharing' : 'Enable public outcome sharing') }}
        </button>
      }
      <fimra-live-status [message]="notice()" />
    </section>
  `,
})
export class OutcomeSharingSettings {
  readonly endpoint = input.required<string | null>();
  protected readonly msg = translate;
  protected readonly sharing = signal<Sharing | null>(null);
  protected readonly saving = signal(false);
  protected readonly notice = signal('');
  private readonly http = inject(HttpClient);
  private readonly destroyRef = inject(DestroyRef);

  constructor() {
    effect(cleanup => {
      const url = this.endpoint();
      this.sharing.set(null);
      this.notice.set('');
      if (!url) return;
      const request = this.http.get<Sharing>(url).subscribe({
        next: settings => this.sharing.set(settings),
        error: () => this.notice.set(translate('Could not load outcome sharing settings.')),
      });
      cleanup(() => request.unsubscribe());
    });
  }

  protected save(enabled: boolean): void {
    const url = this.endpoint();
    if (!url || this.saving()) return;
    this.saving.set(true);
    this.notice.set('');
    this.http.put<Sharing>(url, { enabled }).pipe(
      takeUntilDestroyed(this.destroyRef), finalize(() => this.saving.set(false)),
    ).subscribe({
      next: settings => {
        if (url !== this.endpoint()) return;
        this.sharing.set(settings);
        this.notice.set(translate('Outcome sharing settings saved.'));
      },
      error: () => {
        if (url === this.endpoint()) this.notice.set(translate('Could not save outcome sharing settings.'));
      },
    });
  }
}
