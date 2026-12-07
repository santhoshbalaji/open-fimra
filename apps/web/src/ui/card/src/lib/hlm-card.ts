import { Directive, input } from '@angular/core';
import { classes } from '@spartan-ng/helm/utils';
import { HlmCardConfig, injectHlmCardConfig } from './hlm-card.token';

@Directive({
	selector: '[hlmCard],hlm-card',
	exportAs: 'hlmCard',
	host: {
		'data-slot': 'card',
		'[attr.data-size]': 'size()',
	},
})
export class HlmCard {
	private readonly _defaultConfig = injectHlmCardConfig();
	public readonly size = input<HlmCardConfig['size']>(this._defaultConfig.size);

	constructor() {
		classes(() => 'min-w-0 border border-divider bg-card text-card-foreground gap-(--card-spacing) rounded-card py-(--card-spacing) text-body [--card-spacing:var(--space-16)] sm:[--card-spacing:var(--space-20)] has-[>img:first-child]:pt-0 data-[size=sm]:[--card-spacing:var(--space-16)] *:[img:first-child]:rounded-t-card *:[img:last-child]:rounded-b-card group/card flex flex-col');
	}
}
