import { translate } from '../language';
import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { RouterLink, UrlTree } from '@angular/router';
import { workspaceFormat, WorkspaceFormat } from '../workspace-format';
import { HlmCard } from '@spartan-ng/helm/card';

@Component({
  selector: 'fimra-stat-tile',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, HlmCard],
  host: { class: 'block min-w-0' },
  // A figure stands on the page beside a thin line, as on the public site, never in a box of its own.
  styles: `dl[data-slot=card] { border: 0; border-inline-start: var(--rule) solid var(--color-divider); border-radius: 0; background: transparent; box-shadow: none; }`,
  template: `
    <dl hlmCard size="sm" class="relative h-full gap-1 px-4 wrap-anywhere">
      <dt class="text-body font-medium text-text-secondary">
        @if (route(); as route) {
          <a class="text-action underline underline-offset-2 after:absolute after:inset-0 focus-visible:after:outline-(length:--focus-width)
            focus-visible:after:outline-offset-(--focus-offset) focus-visible:after:outline-focus"
            [routerLink]="route" [attr.aria-describedby]="valueId()">{{ msg(label()) }}</a>
        } @else if (href(); as href) {
          <a class="inline-flex min-h-(--target-web) min-w-(--target-web) items-center rounded-control text-action underline underline-offset-2"
            [href]="href">{{ msg(label()) }}</a>
        } @else { {{ msg(label()) }} }
      </dt>
      <dd class="atlas-kpi" [attr.id]="valueId()">{{ displayValue() }}</dd>
      <dd class="text-label text-text-muted">{{ msg(scope()) }}</dd>
      @if (freshAt(); as updated) {
        <dd class="text-label text-text-secondary">
          {{ msg(freshnessLabel()) }} <time [attr.datetime]="updated.toISOString()">{{ format().dateTime(updated) }}</time>
        </dd>
      }
    </dl>
  `
})
export class StatTile {
  protected readonly msg = translate;
  readonly value = input.required<number | string>();
  readonly label = input.required<string>();
  readonly scope = input.required<string>();
  readonly freshAt = input<Date>();
  readonly freshnessLabel = input('Updated');
  readonly href = input<string>();
  readonly route = input<UrlTree>();
  readonly valueId = input<string>();
  readonly format = input<Pick<WorkspaceFormat, keyof WorkspaceFormat>>(workspaceFormat);

  protected readonly displayValue = computed(() => {
    const value = this.value();
    return typeof value === 'number' ? this.format().number(value) : translate(value);
  });
}
