import { Directive } from '@angular/core';
import { classes } from '@spartan-ng/helm/utils';

@Directive({
	selector: '[hlmEmpty],hlm-empty',
	exportAs: 'hlmEmpty',
	host: { 'data-slot': 'empty' },
})
export class HlmEmpty {
	constructor() {
		classes(
			() => 'gap-2 border-y border-divider py-4 flex w-full min-w-0 flex-1 flex-col items-start justify-center text-start',
		);
	}
}
