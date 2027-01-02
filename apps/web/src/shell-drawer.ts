import { Component, effect, input, output, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AccountChoices } from './shell-account';
import { type DestinationPath, type Section } from './shell-navigation';
import { ShellIcon } from './ui/shell-icon';
import { SidePanel } from './ui/side-panel';

/** The phone menu: pages without a bottom tab, Settings and the person menu. */
@Component({
  selector: 'fimra-shell-drawer',
  imports: [RouterLink, ShellIcon, SidePanel],
  template: `
    <fimra-side-panel [heading]="msg('Menu')" [closeLabel]="msg('Close')" [sheetOnly]="true" (closed)="drawerClosed()">
      <div class="shell-drawer">
        <p class="drawer-person">{{ name() }} · {{ workspace.current()?.name }}</p>
        <nav [attr.aria-label]="msg('More pages')">
          @for (item of links(); track item.name) {
            <a class="drawer-row" [routerLink]="navigation.href(item.path)" (click)="dismiss(item.path, $event)"
               [attr.aria-current]="navigation.section()?.name === item.name ? 'page' : null">
              <svg [fimraIcon]="item.icon" aria-hidden="true"></svg>{{ msg(item.label) }}
            </a>
          }
        </nav>
        @if (otherWorkspaces().length) {
          <div role="group" [attr.aria-label]="msg('Switch unit')">
            @for (other of otherWorkspaces(); track other.slug) {
              <button type="button" class="drawer-row" (click)="close(); switchWorkspace(other.slug)">{{ msg('Open {0}', [other.name]) }}</button>
            }
          </div>
        }
        <div role="group" [attr.aria-label]="msg('Display')">
          <button type="button" class="drawer-row" [attr.aria-pressed]="appearance.theme() === 'dark'" (click)="appearance.toggle()">{{ msg('Dark theme') }}</button>
          <button type="button" class="drawer-row" [attr.aria-pressed]="filters.lowBandwidth()"
                  (click)="filters.setLowBandwidth(!filters.lowBandwidth())">{{ msg('Low bandwidth') }}</button>
          <button type="button" class="drawer-row" [attr.aria-pressed]="wallDisplay.enabled()" (click)="wallDisplay.toggle()">{{ msg('Wall display') }}</button>
        </div>
        <label class="drawer-language">{{ msg('Language') }}
          <select (change)="preference.choose($any($event.target).value)">
            <option value="">{{ msg('Use workspace or browser language') }}</option>
            @for (code of preference.supported; track code) {
              <option [value]="code" [attr.lang]="code" [selected]="code === language()">{{ languageName(code) }}</option>
            }
          </select>
        </label>
        <div role="group" [attr.aria-label]="msg('Account')">
          <button type="button" class="drawer-row" (click)="auth.signOut(true)">{{ msg('Switch account') }}</button>
          <button type="button" class="drawer-row" (click)="auth.signOut()">{{ msg('Sign out') }}</button>
        </div>
      </div>
    </fimra-side-panel>
  `
})
export class ShellDrawer extends AccountChoices {
  readonly request = input.required<{ trigger: HTMLElement }>();
  readonly name = input.required<string>();
  readonly links = input.required<readonly (Section & { path: DestinationPath })[]>();
  readonly destinationClosed = output<void>();
  private readonly panel = viewChild(SidePanel);
  private openingDestination?: DestinationPath;

  constructor() {
    super();
    effect(() => {
      const { trigger } = this.request();
      this.openingDestination = undefined;
      this.panel()?.show(() => this.openingDestination ? null : trigger);
    });
  }

  protected dismiss(path: DestinationPath, event: MouseEvent): void {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    this.openingDestination = path !== this.navigation.path() ? path : undefined;
    this.panel()?.close();
  }

  protected close(): void {
    this.openingDestination = undefined;
    this.panel()?.close();
  }

  protected drawerClosed(): void {
    if (this.openingDestination === this.navigation.path()) this.destinationClosed.emit();
  }
}
