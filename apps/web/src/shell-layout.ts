import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, inject, signal } from '@angular/core';

/** Phones and portrait tablets get the slim top bar, bottom tabs and the menu. */
@Injectable()
export class ShellLayout {
  private readonly browser = inject(DOCUMENT).defaultView;
  private readonly layout = signal(this.viewportIsPhone());
  readonly phone = this.layout.asReadonly();

  constructor() {
    const onResize = () => this.layout.set(this.viewportIsPhone());
    this.browser?.addEventListener('resize', onResize);
    inject(DestroyRef).onDestroy(() => this.browser?.removeEventListener('resize', onResize));
  }

  private viewportIsPhone(): boolean {
    return phoneViewport(this.browser);
  }
}

export function phoneViewport(browser: Window | null | undefined): boolean {
  const width = browser?.innerWidth ?? 0;
  const height = browser?.innerHeight ?? 0;
  return width < 768 || (width <= 1024 && height >= width) || (width < 1024 && height < 480);
}
