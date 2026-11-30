import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { translate } from '../language';
import { RouterLink, type UrlTree } from '@angular/router';
import { HlmButton } from '@spartan-ng/helm/button';
import { workspaceFormat, WorkspaceFormat } from '../workspace-format';

export interface TimelineEvent {
  id: string;
  title: string;
  at: Date;
  milestone?: boolean;
  detail?: string;
  link?: UrlTree;
}

let timelineId = 0;

@Component({
  selector: 'fimra-timeline',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [HlmButton, RouterLink],
  host: { class: 'block min-w-0' },
  styleUrl: './workspace-target.css',
  template: `
    <div class="grid gap-3">
      @if (hasOtherActivity()) {
        <button type="button" hlmBtn variant="outline" class="justify-self-start"
          [attr.aria-controls]="activityId" [attr.aria-expanded]="showAll()" (click)="showAll.set(!showAll())">
          {{ msg(showAll() ? milestonesLabel() : allActivityLabel()) }}
        </button>
      }
      @if (visibleEvents().length === 0) {
        <p class="text-body text-text-secondary">{{ msg(emptyLabel()) }}</p>
      }
      <ol [id]="activityId" role="list" class="divide-y divide-divider border-y border-divider">
        @for (event of visibleEvents(); track event.id) {
          <li class="grid gap-x-4 gap-y-1 py-2 wrap-anywhere sm:grid-cols-[minmax(0,2fr)_minmax(8rem,1fr)]">
            @if (event.link) {
              <p class="font-medium" [class.font-semibold]="event.milestone"><a class="text-action underline" [routerLink]="event.link">{{ msg(event.title) }}</a></p>
            } @else {
              <p class="font-medium" [class.font-semibold]="event.milestone">{{ msg(event.title) }}</p>
            }
            <p class="telemetry text-label text-text-secondary sm:text-end">
              <time [attr.datetime]="event.at.toISOString()">{{ format().dateTime(event.at) }}</time>
              <span aria-hidden="true"> · </span>{{ format().age(event.at, now()) }}
            </p>
            @if (event.detail) { <p class="text-body whitespace-pre-line sm:col-span-2">{{ event.detail }}</p> }
          </li>
        }
      </ol>
    </div>
  `
})
export class Timeline {
  protected readonly msg = translate;
  readonly events = input.required<readonly TimelineEvent[]>();
  readonly now = input.required<Date>();
  readonly format = input<Pick<WorkspaceFormat, keyof WorkspaceFormat>>(workspaceFormat);
  readonly milestonesLabel = input('Show milestones');
  readonly allActivityLabel = input('Show all activity');
  readonly emptyLabel = input('No milestones yet.');

  protected readonly activityId = `fimra-activity-${++timelineId}`;
  protected readonly showAll = signal(false);
  private readonly milestones = computed(() => this.events().filter(event => event.milestone));
  protected readonly hasOtherActivity = computed(() => this.milestones().length < this.events().length);
  protected readonly visibleEvents = computed(() => this.showAll() ? this.events() : this.milestones());
}
