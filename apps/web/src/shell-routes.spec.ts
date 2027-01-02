import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { describe, expect, it } from 'vitest';
import { AuthService } from './auth';
import { WEB_CONFIG } from './config';
import { ShellNavigation, homePath } from './shell-navigation';
import { phoneViewport } from './shell-layout';
import { shellRoutes } from './shell-routes';
import { WorkspaceService } from './workspace';

@Component({ selector: 'fimra-test-screen', template: '' })
class Screen {
  canLeave = true;
  confirmLeaving(): Promise<boolean> { return Promise.resolve(this.canLeave); }
}

describe('Shell routes', () => {
  function prepare(role: string, path: string, kind?: 'national') {
    TestBed.configureTestingModule({ providers: [
      provideHttpClient(), provideHttpClientTesting(),
      provideRouter(shellRoutes.map(route => route.loadComponent ?
        { ...route, loadComponent: undefined, component: Screen } : route)),
      ShellNavigation,
      { provide: AuthService, useValue: { user: signal({ profile: { sub: 'synthetic' } }) } },
      { provide: WEB_CONFIG, useValue: { apiBaseUrl: 'https://api.test' } }
    ] });
    TestBed.inject(WorkspaceService);
    TestBed.tick();
    TestBed.inject(HttpTestingController).expectOne('https://api.test/api/v1/me').flush({
      roleAssignments: role ? [{ role, unit: { path }, workspace: { slug: 'demo', name: 'Demo State', kind } }] : []
    });
    return { router: TestBed.inject(Router), navigation: TestBed.inject(ShellNavigation) };
  }

  it.each([
    ['state.admin', 'state_admin', 'ds', true, true],
    ['division.officer', 'division_officer', 'ds.c1.d1', false, true],
    ['beat.guard', 'field_staff', 'ds.c1.d1.r1.b1', false, false],
    ['no.role', '', '', false, false]
  ])('filters routes for %s', async (_, role, path, layers, forms) => {
    const { router, navigation } = prepare(role, path);
    const harness = await RouterTestingHarness.create('/');
    expect(router.url).toBe(role ? '/map?workspace=demo' : '/');
    expect(navigation.menu().map(item => item.name)).toEqual(role ? ['Map', 'Cases', 'Returns', 'Preparation', 'Dashboard', 'Settings'] : []);
    const links = navigation.authorized().map(item => item.name);
    expect(links.includes('Layers')).toBe(layers);
    expect(links.includes('Setup')).toBe(layers);
    expect(links.includes('Duty list')).toBe(layers);
    expect(links.includes('Response times')).toBe(layers);
    expect(links.includes('State')).toBe(layers);
    expect(links.includes('Forms')).toBe(forms);
    expect(links.includes('GIS link')).toBe(!!role);
    expect(links.includes('Field phones')).toBe(!!role);
    expect(links.includes('Field reports')).toBe(!!role);
    await harness.navigateByUrl('/settings/layers');
    expect(router.url).toBe(layers ? '/settings/layers?workspace=demo' : role ? '/restricted' : '/');
    await harness.navigateByUrl('/settings/duty');
    expect(router.url).toBe(layers ? '/settings/duty?workspace=demo' : role ? '/restricted' : '/');
    await harness.navigateByUrl('/settings/incident-response');
    expect(router.url).toBe(layers ? '/settings/incident-response?workspace=demo' : role ? '/restricted' : '/');
    await harness.navigateByUrl('/settings/forms');
    expect(router.url).toBe(forms ? '/settings/forms?workspace=demo' : role ? '/restricted' : '/');
    await harness.navigateByUrl('/settings');
    expect(router.url).toBe(layers ? '/settings/setup?workspace=demo' : forms ? '/settings/forms?workspace=demo' : role ? '/settings/gis?workspace=demo' : '/');
    await harness.navigateByUrl('/returns');
    expect(router.url).toBe(role ? '/returns/daily?workspace=demo' : '/');
    await harness.navigateByUrl('/returns/field');
    expect(router.url).toBe(role ? '/returns/field?workspace=demo' : '/');
  });

  it('keeps every old link working, with its query', async () => {
    const { router } = prepare('state_admin', 'ds');
    const harness = await RouterTestingHarness.create('/');
    for (const [old, path] of [
      ['/monitor/map', '/map'], ['/monitor/alerts', '/cases'], ['/monitor/incidents', '/cases/incidents'],
      ['/reports/field', '/returns/field'], ['/reports/daily', '/returns/daily'], ['/reports/situation', '/returns/situation'],
      ['/reports/state', '/returns/state'], ['/reports/operations', '/preparation']
    ]) {
      await harness.navigateByUrl(old + '?workspace=demo&hours=36');
      expect(router.url).toBe(path + '?workspace=demo&hours=36');
    }
    await harness.navigateByUrl('/reports/daily?workspace=demo&day=2027-01-02&unit=ds.c1');
    expect(router.url).toBe('/returns/daily?workspace=demo&day=2027-01-02&unit=ds.c1');
    await harness.navigateByUrl('/monitor/alerts?workspace=demo&alert=42&queue=triage');
    expect(router.url).toBe('/map?workspace=demo&alert=42');
    await harness.navigateByUrl('/cases?workspace=demo&alert=42&work=due_now');
    expect(router.url).toBe('/map?workspace=demo&work=due_now&alert=42');
  });

  it('opens the national workspace with only States and Returns', async () => {
    const { router, navigation } = prepare('national_nodal', '', 'national');
    const harness = await RouterTestingHarness.create('/');
    expect(router.url).toBe('/national?workspace=demo');
    expect(navigation.menu().map(item => item.label)).toEqual(['States', 'Returns']);
    await harness.navigateByUrl('/national/returns?view=submissions&unitPath=hub.demo');
    expect(router.url).toBe('/national/returns?workspace=demo&view=submissions');
    await harness.navigateByUrl('/cases/incidents');
    expect(router.url).toBe('/restricted');
  });

  it('opens Returns first for a national role without States', async () => {
    const { router, navigation } = prepare('national_public', '', 'national');
    await RouterTestingHarness.create('/');
    expect(router.url).toBe('/national/returns?workspace=demo');
    expect(navigation.menu().map(item => item.label)).toEqual(['Returns']);
  });

  it('restores a legacy alert link and permits only in-scope filters', async () => {
    const { router } = prepare('division_officer', 'ds.c1.d1');
    const harness = await RouterTestingHarness.create('/?workspace=demo&alert=42&hours=036&class=outside&unitPath=ds.c1.d1.r1&token=test');
    expect(router.url).toBe('/map?workspace=demo&unitPath=ds.c1.d1.r1&hours=36&class=outside&alert=42');
    await harness.navigateByUrl('/returns/field?workspace=demo&unitPath=ds.c2&decision=approved');
    expect(router.url).toBe('/returns/field?workspace=demo&decision=approved');
    await harness.navigateByUrl('/cases?workspace=other&alert=42');
    expect(router.url).toBe('/restricted');
  });

  it('keeps the map address: time, work list, large fires and filters', async () => {
    const { router } = prepare('state_admin', 'ds');
    const harness = await RouterTestingHarness.create('/');
    await harness.navigateByUrl('/map?workspace=demo&window=month:2026-03&work=needs_unit&large=1&land=all&steady=0&alert=7');
    expect(router.url).toBe('/map?workspace=demo&window=month:2026-03&work=needs_unit&large=1&land=all&steady=0&alert=7');
    await harness.navigateByUrl('/map?workspace=demo&window=month:2026-13&work=other&large=yes');
    expect(router.url).toBe('/map?workspace=demo');
  });

  it('opens My work first for field roles on a phone, and the map on a computer', () => {
    const workspace = (roles: string[]) => ({ current: () => ({ slug: 'demo' }), setupPending: () => false,
      roles: () => roles.map(role => ({ role, hierarchy: 'territorial', path: 'ds' })) }) as unknown as WorkspaceService;
    expect(homePath(workspace(['field_staff']), true)).toBe('/dashboard');
    expect(homePath(workspace(['range_officer', 'field_staff']), true)).toBe('/dashboard');
    expect(homePath(workspace(['field_staff']), false)).toBe('/map');
    expect(homePath(workspace(['division_officer', 'field_staff']), true)).toBe('/map');
    expect(phoneViewport({ innerWidth: 390, innerHeight: 844 } as Window)).toBe(true);
    expect(phoneViewport({ innerWidth: 1440, innerHeight: 900 } as Window)).toBe(false);
  });

  it('preserves authorized legacy feed-health links', async () => {
    const { router } = prepare('state_admin', 'ds');
    await RouterTestingHarness.create('/?workspace=demo&view=feed-health');
    expect(router.url).toBe('/dashboard?workspace=demo&view=feed-health');
  });

  it('leaves the form templates route only after the designer allows it', async () => {
    const { router } = prepare('state_admin', 'ds');
    const harness = await RouterTestingHarness.create();
    const forms = await harness.navigateByUrl('/settings/forms?workspace=demo', Screen);
    forms.canLeave = false;
    expect(await router.navigateByUrl('/settings/gis?workspace=demo')).toBe(false);
    expect(router.url).toBe('/settings/forms?workspace=demo');
    forms.canLeave = true;
    expect(await router.navigateByUrl('/settings/gis?workspace=demo')).toBe(true);
    expect(router.url).toBe('/settings/gis?workspace=demo');
  });
});
