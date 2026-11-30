import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { markPath, type MarkShape } from '../../../../packages/map-symbols/geometry';
import symbols from '../../../../services/geo-worker/situation-report-symbols.json';
import type { ForestClass } from '../detection-classes';

@Component({
  selector: 'svg[fimraMapMark]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { viewBox: '0 0 20 20', width: '20', height: '20', 'aria-hidden': 'true', class: 'shrink-0' },
  template: `
    <svg:path [attr.d]="path()" [attr.fill]="ring() ? 'none' : fill()" stroke="var(--map-age-outline)"
      [attr.stroke-width]="ring() ? 5 : 2" stroke-linejoin="round" />
    @if (ring()) {
      <svg:path [attr.d]="path()" fill="none" [attr.stroke]="fill()" stroke-width="2.5" />
    }
  `
})
export class MapMark {
  readonly forestClass = input<ForestClass | ''>('', { alias: 'fimraMapMark' });
  readonly age = input(0);

  private readonly mark = computed(() => symbols.forestClasses[this.forestClass() || 'inside']);
  protected readonly ring = computed(() => this.mark().shape === 'ring');
  protected readonly path = computed(() => markPath(
    this.ring() ? 'circle' : this.mark().shape as MarkShape, 10, this.mark().radius
  ));
  protected readonly fill = computed(() => this.mark().palette === 'age'
    ? 'var(--map-age-' + (this.age() + 1) + ')'
    : 'var(--map-neutral-mark)');
}
