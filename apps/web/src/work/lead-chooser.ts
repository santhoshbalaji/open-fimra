import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { translate } from '../language';
import { roleName } from '../roles';
import type { CaseLead } from '../cases';
import { LiveStatus } from '../ui/live-status';

interface Person { id: string; name: string; kind: 'duty' | 'help' | 'unit'; group: string; role: string; unit: string; openCases: number }
const kinds = { duty: 'On duty now', help: 'Units asked for help', unit: 'Everyone in the unit' } as const;

/** Choose the person who leads the response: on duty first, then units asked for help, then the unit's people. */
@Component({
  selector: 'fimra-lead-chooser',
  imports: [HlmButtonImports, LiveStatus],
  template: `
    <form class="lead-chooser" (submit)="$event.preventDefault(); save()" (keydown.escape)="closed.emit()">
      <h3 tabindex="-1" id="lead-title">{{ msg('Choose the lead') }}</h3>
      <label class="search"><span class="sr-only">{{ msg('Search people') }}</span>
        <input type="search" [placeholder]="msg('Search by name or unit')" [value]="search()" (input)="search.set($any($event.target).value)" />
      </label>
      @if (people() === null) {
        <p data-working>{{ msg('Loading the duty list…') }}</p>
      } @else if (!shown().length) {
        <p>{{ search() ? msg('Nobody matches this search.') : msg('Nobody can lead this case yet. Add people to the unit first.') }}</p>
      } @else {
        @if (!onDuty()) { <p class="hint">{{ msg('Nobody is on the duty list now, so the unit’s people are shown.') }}</p> }
        @for (group of groups(); track group.kind) {
          <fieldset>
            <legend>{{ msg(group.title) }}</legend>
            @for (person of group.people; track person.id) {
              <label class="person">
                <input type="radio" name="lead" [value]="person.id" [checked]="chosen() === person.id" (change)="chosen.set(person.id)" />
                <span><strong>{{ person.name }}</strong>
                  <small>{{ person.role && roleName(person.role) }}@if (person.role && person.unit) { · }{{ person.unit }}@if (person.openCases) { · {{ msg('{0} open', [person.openCases]) }}}</small></span>
              </label>
            }
          </fieldset>
        }
      }
      <label class="note">{{ msg('Note for the lead (optional)') }}
        <textarea rows="2" maxlength="500" [value]="note()" (input)="note.set($any($event.target).value)"></textarea>
      </label>
      <fimra-live-status [message]="message()" />
      <div class="actions">
        <button hlmBtn type="submit" [busy]="saving()" [disabled]="!chosen() || saving()">{{ msg('Save lead') }}</button>
        <button hlmBtn type="button" variant="ghost" (click)="closed.emit()">{{ msg('Cancel') }}</button>
      </div>
    </form>`
})
export class LeadChooser {
  protected readonly msg = translate;
  protected readonly roleName = roleName;
  /** The case's address: …/alerts/{id}. */
  readonly url = input.required<string>();
  readonly saved = output<CaseLead>();
  readonly closed = output<void>();
  private readonly http = inject(HttpClient);
  protected readonly people = signal<Person[] | null>(null);
  protected readonly search = signal('');
  protected readonly note = signal('');
  protected readonly chosen = signal('');
  protected readonly saving = signal(false);
  protected readonly message = signal('');
  protected readonly onDuty = computed(() => this.people()?.some(person => person.kind === 'duty') ?? false);
  protected readonly shown = computed(() => {
    const words = this.search().trim().toLowerCase();
    return (this.people() ?? []).filter(person => !words || `${person.name} ${person.unit} ${person.role && roleName(person.role)}`.toLowerCase().includes(words));
  });
  protected readonly groups = computed(() => (Object.keys(kinds) as Person['kind'][])
    .map(kind => ({ kind, title: kinds[kind], people: this.shown().filter(person => person.kind === kind) }))
    .filter(group => group.people.length));

  constructor() {
    effect(onCleanup => {
      const request = this.http.get<Person[]>(this.url() + '/lead').subscribe({
        next: people => this.people.set(people),
        error: () => { this.people.set([]); this.message.set(translate('Could not load the duty list. Try again.')); }
      });
      onCleanup(() => request.unsubscribe());
    });
  }

  protected save(): void {
    if (!this.chosen() || this.saving()) return;
    this.saving.set(true);
    this.message.set('');
    this.http.post<CaseLead>(this.url() + '/lead', { userId: this.chosen(), note: this.note().trim() }).subscribe({
      next: lead => {
        this.saving.set(false);
        this.message.set(translate('Lead saved: {0}', [lead.name]));
        this.saved.emit(lead);
      },
      error: (error: HttpErrorResponse) => {
        this.saving.set(false);
        this.message.set(typeof error.error?.error === 'string' ? translate(error.error.error) : translate('Lead not saved. Try again.'));
      }
    });
  }
}
