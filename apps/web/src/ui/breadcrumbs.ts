import { translate } from '../language';
import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink, type UrlTree } from '@angular/router';

export interface BreadcrumbLink {
  label: string;
  href: string | UrlTree;
}

@Component({
  selector: 'fimra-breadcrumbs',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <nav [attr.aria-label]=" msg('Breadcrumb') ">
      <ol class="flex flex-wrap items-center gap-x-2 text-label text-text-secondary" role="list">
        @for (link of ancestors(); track $index) {
          <li class="flex min-w-0 items-center gap-2 wrap-anywhere">
            @if (typeof link.href === 'string') {
              <a class="crumb-link" [href]="link.href">{{ link.label }}</a>
            } @else {
              <a class="crumb-link" [routerLink]="link.href">{{ link.label }}</a>
            }
            <span aria-hidden="true" class="text-text-secondary">/</span>
          </li>
        }
        <li class="min-w-0 wrap-anywhere"><span aria-current="page">{{ current() }}</span></li>
      </ol>
    </nav>
  `,
  styles: `
    .crumb-link {
      display: inline-flex;
      align-items: center;
      min-block-size: var(--target-web);
      min-inline-size: var(--target-web);
      border-radius: var(--radius-control);
      color: var(--color-action);
      text-decoration: underline;
      text-underline-offset: .2em;
    }
  `
})
export class Breadcrumbs {
  protected readonly msg = translate;
  readonly ancestors = input<readonly BreadcrumbLink[]>([]);
  readonly current = input.required<string>();
}
