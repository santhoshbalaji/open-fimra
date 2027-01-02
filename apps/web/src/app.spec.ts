import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, signal, viewChild, type TemplateRef } from '@angular/core';
import { DeferBlockBehavior, DeferBlockState, TestBed } from '@angular/core/testing';
import { Router, provideRouter, withDisabledInitialNavigation } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './app';
import { AuthService } from './auth';
import { WEB_CONFIG } from './config';
import { stubLayoutApis } from './overlay-testing';
import { ThemeService } from './theme';
import { WallDisplay } from './wall-display';
import { WorkspaceService } from './workspace';

@Component({
  template: `
    <ng-template #freshness><p>Updated just now</p></ng-template>
    <ng-template #primary><button type="button">Page action</button></ng-template>
  `
})
class Screen {
  readonly pageFreshness = viewChild<TemplateRef<unknown>>('freshness');
  readonly pagePrimary = viewChild<TemplateRef<unknown>>('primary');
}

describe('App shell', () => {
  function open(hasWorkspace = true, demo = false) {
    stubLayoutApis();
    vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
    const workspace = {
      current: signal(hasWorkspace ? {slug: 'demo', name: 'Demo'} : null),
      loaded: signal(true), failed: signal(false), canManageLayers: signal(false), canDesignForms: signal(false), canReviewCases: signal(false),
      workspaces: signal([]), jurisdictions: signal([['ds.c1.d1', 'Demo division']]),
      allowsScope: (path: string) => path === 'ds.c1.d1' || path.startsWith('ds.c1.d1.'),
      bootstrapAvailable: signal(false), setupPending: signal(false), roles: signal([])
    };
    const auth = {
      user: signal<{profile: {name: string; email: string}} | null>({profile: {name: 'Demo Officer', email: 'officer@example.invalid'}}),
      error: signal(''), open: async () => undefined, signOut: vi.fn(),
      opening: signal(false), signedOut: signal(false)
    };
    TestBed.configureTestingModule({
      deferBlockBehavior: DeferBlockBehavior.Manual,
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter(['map', 'cases', 'cases/incidents', 'returns/daily', 'returns/field'].map(path => ({ path, component: Screen })), withDisabledInitialNavigation()),
        {provide: WEB_CONFIG, useValue: {apiBaseUrl: 'https://api.test', demo}},
        {provide: AuthService, useValue: auth},
        {provide: ThemeService, useValue: {theme: signal('light')}},
        {provide: WorkspaceService, useValue: workspace}]
    });
    // This suite checks shell states and controls. The route tests use the actual guards.
    vi.spyOn(TestBed.inject(Router), 'initialNavigation').mockImplementation(() => undefined);
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    return {fixture, auth, workspace, page: fixture.nativeElement as HTMLElement};
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('fimra.lowBandwidth');
    localStorage.removeItem('fimra.wallDisplay');
  });

  it('renders a screen’s freshness and actions in the shared page header', async () => {
    const {fixture, page} = open();
    await TestBed.inject(Router).navigateByUrl('/map?workspace=demo');
    fixture.detectChanges();
    // The map's own panel carries its title.
    expect(page.querySelector('main .shell-page-header')).toBeNull();
    await TestBed.inject(Router).navigateByUrl('/cases?workspace=demo');
    fixture.detectChanges();
    const header = page.querySelector('main .shell-page-header fimra-page-header');
    expect(header?.querySelector('h1')?.textContent).toBe('Cases');
    expect(header?.textContent).toContain('Updated just now');
    expect(header?.textContent).toContain('Page action');
  });

  it('starts in normal display mode and applies a saved wall display choice', () => {
    const { fixture, page } = open();
    const wallDisplay = TestBed.inject(WallDisplay);
    expect(page.hasAttribute('data-wall-display')).toBe(false);

    wallDisplay.toggle();
    fixture.detectChanges();
    expect(page.hasAttribute('data-wall-display')).toBe(true);
    expect(localStorage.getItem('fimra.wallDisplay')).toBe('true');

    // A new browser load reads the saved choice.
    expect(new WallDisplay().enabled()).toBe(true);
    wallDisplay.toggle();
    fixture.detectChanges();
    expect(page.hasAttribute('data-wall-display')).toBe(false);
    expect(new WallDisplay().enabled()).toBe(false);
  });

  it('uses the wall display choice for this load when storage is blocked', () => {
    const blocked = () => { throw new DOMException('Storage is blocked', 'SecurityError'); };
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked });
    const wallDisplay = new WallDisplay();
    expect(wallDisplay.enabled()).toBe(false);
    wallDisplay.toggle();
    expect(wallDisplay.enabled()).toBe(true);
  });

  it('shows the five pages in the top bar and the notice with Emergency 112 on every page', async () => {
    const {fixture, page} = open();
    await TestBed.inject(Router).navigateByUrl('/returns/field?workspace=demo');
    fixture.detectChanges();
    const menu = page.querySelector('header.topbar nav.top-nav')!;
    expect([...menu.querySelectorAll('a')].map(link => link.textContent.trim())).toEqual(['Map', 'Cases', 'Returns', 'Preparation', 'Dashboard']);
    expect(menu.querySelector('[aria-current=page]')?.textContent.trim()).toBe('Returns');
    expect(page.querySelector('.shell-page-header h1')?.textContent).toBe('Returns');
    const tabs = page.querySelector('nav.page-tabs')!;
    expect([...tabs.querySelectorAll('a')].map(link => link.textContent.trim())).toEqual(['Daily', 'Field reports', 'Situation']);
    expect(tabs.querySelector('[aria-current=page]')?.textContent.trim()).toBe('Field reports');
    expect(page.querySelector('.independence-strip')?.textContent).toContain('Not an official government service.');
    expect(page.querySelector<HTMLAnchorElement>('.independence-strip a')?.href).toBe('tel:112');
    expect(page.querySelector('.bottom-tabs')).toBeNull();
  });

  it('gives a phone four bottom tabs and keeps the rest in the menu', async () => {
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('innerHeight', 844);
    const {fixture, page} = open();
    await TestBed.inject(Router).navigateByUrl('/cases?workspace=demo');
    fixture.detectChanges();
    expect(page.querySelector('nav.top-nav')).toBeNull();
    const tabs = page.querySelector('nav.bottom-tabs')!;
    expect([...tabs.querySelectorAll('a')].map(link => link.textContent.trim())).toEqual(['Map', 'Cases', 'Returns', 'Dashboard']);
    expect(tabs.querySelector('[aria-current=page]')?.textContent.trim()).toBe('Cases');
    expect(page.querySelector('.independence-strip')?.nextElementSibling).toBe(tabs);
    expect(page.querySelector('button.menu-trigger')?.getAttribute('aria-label')).toBe('Menu');
  });

  it('resolves a legacy scope and offers only units that can be selected', async () => {
    const {fixture, page} = open();
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/cases/incidents?workspace=demo&hours=53&unitPath=ds.c1.d1.r1');
    fixture.detectChanges();
    for (const block of await fixture.getDeferBlocks()) await block.render(DeferBlockState.Complete);
    TestBed.inject(HttpTestingController).expectOne(request => request.url.endsWith('/situation-report/units')).flush({
      units: [
        { path: 'ds.c1.d1.r1', name: 'Demo Range', levelLabel: 'Range' },
        { path: 'ds.c2.d1', name: 'Other Division', levelLabel: 'Division' }
      ]
    });
    fixture.detectChanges();

    expect(page.querySelector<HTMLSelectElement>('#filter-period')?.value).toBe('custom');
    expect(page.querySelector<HTMLInputElement>('#filter-hours')?.value).toBe('53');
    const unit = page.querySelector<HTMLButtonElement>('.unit-filter-field button')!;
    expect(unit.textContent.trim()).toBe('Demo Range (Range)');
    unit.click();
    fixture.detectChanges();
    expect(page.querySelector('.unit-filter-results')?.textContent).toContain('Demo Range (Range)');
    expect(page.querySelector('.unit-filter-results')?.textContent).not.toContain('Other Division');
    expect(router.url).toContain('hours=53&unitPath=ds.c1.d1.r1');
  });

  it('explains restricted access and offers an account switch', () => {
    const {auth, page} = open(false);
    expect(page.querySelector('main h1')?.textContent).toBe('Restricted access');
    expect(page.querySelector('main')?.textContent).toContain('Signed in as Demo Officer (officer@example.invalid).');
    expect(page.querySelector('main')?.textContent).toContain('Ask your workspace administrator');
    expect(page.querySelector('router-outlet')).toBeNull();
    Array.from(page.querySelectorAll('button')).find(button => button.textContent.trim() === 'Switch account')!.click();
    expect(auth.signOut).toHaveBeenCalledWith(true);
  });

  it('shows the shared demo notice and links before sign-in and after sign-out', () => {
    const {fixture, auth, page} = open(true, true);
    auth.user.set(null);
    fixture.detectChanges();
    expect(page.querySelector('main h1')?.textContent).toBe('Sign in to Open FIMRA');
    const notice = page.querySelector('aside.demo-notice[aria-label="Demo environment notice"]')!;
    expect(notice.textContent).toContain('People with the same role can edit entries.');
    expect(notice.textContent).toContain('Data resets nightly.');
    expect([...notice.querySelectorAll('a')].map(link => link.href)).toEqual([
      'https://fimra.cloud/privacy/#demo', 'https://github.com/santhoshbalaji/open-fimra'
    ]);

    auth.signedOut.set(true);
    fixture.detectChanges();
    expect(page.querySelector('main h1')?.textContent).toBe('You signed out');
    expect(page.querySelector('.demo-notice')).toBe(notice);
  });

  it('keeps low bandwidth, theme and sign-out in the person menu', async () => {
    localStorage.setItem('fimra.lowBandwidth', 'true');
    const {fixture, page} = open();
    for (const block of await fixture.getDeferBlocks()) await block.render(DeferBlockState.Complete);
    page.querySelector<HTMLButtonElement>('button.account-trigger')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const item = (name: string) => [...document.querySelectorAll<HTMLElement>('[role^=menuitem]')]
      .find(element => element.textContent.trim() === name)!;
    for (const name of ['Dark theme', 'Low bandwidth', 'Wall display', 'Switch account', 'Sign out']) expect(item(name)).toBeTruthy();
    const lowBandwidth = item('Low bandwidth');
    expect(lowBandwidth.getAttribute('aria-checked')).toBe('true');
    lowBandwidth.click();
    fixture.detectChanges();
    expect(localStorage.getItem('fimra.lowBandwidth')).toBe('false');
  });

  it('includes the whole visible name in the account label', async () => {
    const {fixture, page} = open();
    for (const block of await fixture.getDeferBlocks()) await block.render(DeferBlockState.Complete);
    const account = page.querySelector('button.account-trigger')!;
    expect(account.getAttribute('aria-label')).toContain(account.querySelector('.user-name')?.textContent);
    expect(account.querySelector('.user-name')?.textContent).toBe('Demo Officer');
  });
});
