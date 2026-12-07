import { translate } from '../language';
import { Component, computed, input } from '@angular/core';
import { Icon, IconName } from './icon';

const icons = {
  overdue: 'triangle-alert', complete: 'check', healthy: 'circle-check', delayed: 'clock',
  quiet: 'bell-off', failing: 'circle-x', step: 'clock', draft: 'file-pen-line', published: 'circle-check',
  'validation-success': 'check', locked: 'lock', pending: 'clock', failed: 'circle-x', queued: 'list-ordered',
  unread: 'bell'
} satisfies Record<string, IconName>;

type Tone = 'urgent' | 'active' | 'success' | 'muted' | 'warning';
const tones: Partial<Record<keyof typeof icons, Tone>> = {
  overdue: 'warning', healthy: 'success', delayed: 'warning', failing: 'urgent',
  published: 'success', 'validation-success': 'success', pending: 'warning', failed: 'urgent',
  queued: 'active', unread: 'active'
};
const workflow = new Map<string, [IconName, Tone]>([
  ['new', ['circle-alert', 'urgent']],
  ['acknowledged', ['check', 'active']],
  ['team sent', ['chevron-right', 'active']],
  ['reached site', ['circle-check', 'active']],
  ['controlled', ['check', 'success']],
  ['extinguished', ['circle-check', 'success']],
  ['first report', ['file-pen-line', 'active']],
  ['final report', ['list-ordered', 'success']],
  ['verified', ['eye', 'success']],
  ['closed', ['lock', 'success']],
  ['false alarm', ['bell-off', 'muted']],
  ['duplicate', ['layers', 'muted']],
  ['controlled burn', ['sun', 'success']],
  ['not reachable', ['circle-x', 'warning']]
]);

function visibleLabel(value: string) {
  const text = value.trim();
  if (!text) throw new Error('A workflow status needs a visible label.');
  return text;
}

@Component({
  selector: 'fimra-status-badge',
  imports: [Icon],
  host: { class: 'inline-flex max-w-full align-middle' },
  styles: `
    .status-pill {
      border-radius: var(--radius-pill);
      overflow-wrap: normal;
      padding: var(--space-4) var(--space-8);
      background: var(--color-surface-subtle);
      color: var(--color-text-secondary);
    }
    [data-tone=urgent] { color: var(--color-danger); background: var(--atlas-error-background); }
    [data-tone=active] { color: var(--color-action); background: var(--color-selected); }
    [data-tone=success] { color: var(--color-success-text); background: var(--atlas-success-background); }
    [data-tone=warning] { color: var(--color-warning-text); background: var(--atlas-warning-background); }
    svg { stroke-width: 2.5; inline-size: .875rem; block-size: .875rem; }
  `,
  template: `
    <span data-slot="badge" class="status-pill inline-flex min-w-0 items-center gap-1 text-label font-semibold break-normal whitespace-normal"
      [attr.data-tone]="appearance()[1]">
      <svg [fimraIcon]="appearance()[0]" aria-hidden="true" class="shrink-0"></svg>
      <span class="min-w-min">{{ msg(label()) }}</span>
    </span>
  `
})
export class StatusBadge {
  protected readonly msg = translate;
  readonly icon = input.required<keyof typeof icons>();
  readonly label = input.required<string, string>({ transform: visibleLabel });
  protected readonly appearance = computed<[IconName, Tone]>(() => {
    const icon = this.icon();
    if (icon === 'step' || icon === 'complete') {
      return workflow.get(this.label().toLowerCase()) ?? [icons[icon], icon === 'complete' ? 'success' : 'muted'];
    }
    return [icons[icon], tones[icon] ?? 'muted'];
  });
}
