import { translate } from './language';
import { Component, computed, inject, input } from '@angular/core';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmDropdownMenu, HlmDropdownMenuCheckbox, HlmDropdownMenuCheckboxIndicator, HlmDropdownMenuItem, HlmDropdownMenuLabel, HlmDropdownMenuSeparator, HlmDropdownMenuTrigger } from '@spartan-ng/helm/dropdown-menu';
import { language, languageName } from './language';
import { LanguagePreference } from './language-preference';
import { AuthService } from './auth';
import { DashboardFilters } from './dashboard-filter-state';
import { ShellNavigation } from './shell-navigation';
import { ThemeService } from './theme';
import { ShellIcon } from './ui/shell-icon';
import { WallDisplay } from './wall-display';
import { WorkspaceService } from './workspace';

/** What the person menu and the phone menu both offer. */
export abstract class AccountChoices {
  protected readonly msg = translate;
  protected readonly appearance = inject(ThemeService);
  protected readonly wallDisplay = inject(WallDisplay);
  protected readonly filters = inject(DashboardFilters);
  protected readonly preference = inject(LanguagePreference);
  protected readonly language = language;
  protected readonly languageName = languageName;
  readonly auth = inject(AuthService);
  readonly workspace = inject(WorkspaceService);
  protected readonly navigation = inject(ShellNavigation);
  protected readonly otherWorkspaces = computed(() =>
    this.workspace.workspaces().filter(other => other.slug !== this.workspace.current()?.slug));
  protected readonly settings = computed(() => this.navigation.menu().find(item => item.name === 'Settings'));

  switchWorkspace(slug: string): void {
    const target = this.workspace.workspaces().find(workspace => workspace.slug === slug);
    this.navigation.go(target?.kind === 'national' ? '/national' : '/map', {
      workspace: slug, unitPath: null, cursor: null, alert: null, detection: null, incident: null, queue: null
    });
  }
}

@Component({
  selector: 'fimra-shell-account',
  imports: [HlmButton, HlmDropdownMenu, HlmDropdownMenuCheckbox, HlmDropdownMenuCheckboxIndicator, HlmDropdownMenuItem, HlmDropdownMenuLabel, HlmDropdownMenuSeparator, HlmDropdownMenuTrigger, ShellIcon],
  template: `
    <button hlmBtn variant="ghost" [hlmDropdownMenuTrigger]="account" class="tool-button account-trigger"
            [attr.aria-label]="msg('Account for ') + name()" [title]="name()">
      <svg fimraIcon="user" aria-hidden="true"></svg>
      <span class="user-name">{{ name() }}</span>
      <svg fimraIcon="chevron-down" class="chevron" aria-hidden="true"></svg>
    </button>
    <ng-template #account>
      <div role="region" class="contents" [attr.aria-label]="msg('Account')">
      <hlm-dropdown-menu class="account-menu">
        @if (otherWorkspaces().length) {
          <div hlmDropdownMenuLabel>{{ msg('Switch unit') }}</div>
          @for (other of otherWorkspaces(); track other.slug) {
            <button hlmDropdownMenuItem (triggered)="switchWorkspace(other.slug)">{{ msg('Open {0}', [other.name]) }}</button>
          }
          <hlm-dropdown-menu-separator />
        }
        @if (settings(); as item) {
          <button hlmDropdownMenuItem (triggered)="navigation.go(item.path)">{{ msg('Settings') }}</button>
        }
        <button hlmDropdownMenuCheckbox [checked]="appearance.theme() === 'dark'" [keepOpen]="false" (triggered)="appearance.toggle()">
          {{ msg('Dark theme') }}<hlm-dropdown-menu-checkbox-indicator />
        </button>
        <button hlmDropdownMenuCheckbox [checked]="filters.lowBandwidth()" [keepOpen]="false"
                (triggered)="filters.setLowBandwidth(!filters.lowBandwidth())">
          {{ msg('Low bandwidth') }}<hlm-dropdown-menu-checkbox-indicator />
        </button>
        <button hlmDropdownMenuCheckbox [checked]="wallDisplay.enabled()" [keepOpen]="false" (triggered)="wallDisplay.toggle()">
          {{ msg('Wall display') }}<hlm-dropdown-menu-checkbox-indicator />
        </button>
        <hlm-dropdown-menu-separator />
        <div hlmDropdownMenuLabel>{{ msg('Language') }}</div>
        <button hlmDropdownMenuItem class="justify-start text-start" (triggered)="preference.choose('')">{{ msg('Use workspace or browser language') }}</button>
        @for (code of preference.supported; track code) {
          <button hlmDropdownMenuItem role="menuitemradio" [attr.aria-checked]="code === language()"
                  [attr.lang]="code" (triggered)="preference.choose(code)">{{ languageName(code) }}</button>
        }
        <hlm-dropdown-menu-separator />
        <button hlmDropdownMenuItem (triggered)="auth.signOut(true)">{{ msg('Switch account') }}</button>
        <button hlmDropdownMenuItem (triggered)="auth.signOut()">{{ msg('Sign out') }}</button>
      </hlm-dropdown-menu>
      </div>
    </ng-template>
  `
})
export class ShellAccount extends AccountChoices {
  readonly name = input.required<string>();
}
