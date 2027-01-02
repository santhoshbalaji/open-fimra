import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth';
import { stubLayoutApis } from './overlay-testing';
import { WEB_CONFIG } from './config';
import { PackForm, SetupState, SetupWizard, StarterPack } from './setup-wizard';
import type { UnitsPage } from './units';
import { WorkspaceService } from './workspace';

const base = 'https://api.test/api/v1/workspaces/demo-state';
const labels = (en: string, hi: string) => ({ en, hi });
const presets = [
  { slug: 'circle-division-range-beat', name: 'State → Circle → Division → Range → Beat', levels: [
    { slug: 'state', labels: labels('State', 'राज्य') }, { slug: 'circle', labels: labels('Circle', 'वृत्त') },
    { slug: 'division', labels: labels('Division', 'प्रभाग') }, { slug: 'range', labels: labels('Range', 'रेंज') },
    { slug: 'beat', labels: labels('Beat', 'बीट') }] },
  { slug: 'circle-division-subdivision-range-section-beat', name: 'State → Circle → Division → Sub-division → Range → Section → Beat',
    levels: [{ slug: 'state', labels: labels('State', 'राज्य') }, { slug: 'sub_division', labels: labels('Sub-division', 'उप-प्रभाग') }] }
];
const unitsPage: UnitsPage = { state: 'Demo State', maxRows: 500, districts: ['North Hills', 'Middle Vale'],
  levels: [{ depth: 0, slug: 'state', labels: labels('State', 'राज्य') }, { depth: 1, slug: 'division', labels: labels('Division', 'प्रभाग') }],
  units: [{ id: '1', depth: 0, code: 'DS', name: 'Demo State', path: 'ds', parentPath: '', districts: [], people: 1, openCases: 0, mapped: false }] };
const peoplePage = { people: [], accounts: true, activeAdmins: 1, maxRows: 500, roles: [], units: [] };

function setupState(overrides: Partial<SetupState> = {}): SetupState {
  return {
    workspace: { slug: 'demo-state', name: 'Demo State' }, mode: 'state', preset: null, hierarchy: 'territorial',
    root: { code: 'DS', path: 'ds', published: false }, boundarySet: false,
    levels: [{ depth: 0, slug: 'state', labels: labels('State', 'राज्य'), units: 0 }],
    layers: [],
    steps: { mode: { status: 'done', updatedAt: '' }, workspace: { status: 'done', updatedAt: '' } },
    firms: { set: false, source: 'none', encryption: true }, emailEnabled: true, finishedAt: null, presets,
    ...overrides
  };
}

describe('SetupWizard', () => {
  let fixture: ComponentFixture<SetupWizard>;
  let http: HttpTestingController;
  const text = () => fixture.nativeElement.textContent as string;
  const button = (label: string) => [...fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>]
    .find(element => element.textContent.trim() === label);
  function choose(trigger: string, option: string): void {
    (document.getElementById(trigger) as HTMLButtonElement).click();
    fixture.detectChanges();
    const item = [...document.querySelectorAll<HTMLElement>('hlm-select-item')].find(element => element.textContent.trim() === option);
    if (!item) throw new Error('No option ' + option);
    item.click();
    fixture.detectChanges();
  }
  const heading = () => (fixture.nativeElement.querySelector('#step-heading') as HTMLElement).textContent.trim();

  function open(state: SetupState): void {
    fixture = TestBed.createComponent(SetupWizard);
    http = TestBed.inject(HttpTestingController);
    fixture.detectChanges();
    http.expectOne(base + '/setup').flush(state);
    fixture.detectChanges();
  }

  beforeEach(() => {
    stubLayoutApis();
    vi.useFakeTimers();
    TestBed.configureTestingModule({ imports: [SetupWizard], providers: [
      provideHttpClient(), provideHttpClientTesting(),
      { provide: AuthService, useValue: { sessionEnded: vi.fn() } },
      { provide: WorkspaceService, useValue: { current: signal({ slug: 'demo-state', name: 'Demo State' }) } },
      { provide: WEB_CONFIG, useValue: { apiBaseUrl: 'https://api.test' } }
    ] });
  });

  afterEach(() => {
    fixture.destroy();
    http.verify();
    vi.useRealTimers();
  });

  const done = { status: 'done' as const, updatedAt: '' };
  const skipped = { status: 'skipped' as const, updatedAt: '' };

  it('opens at the first unfinished step and lists every step with its status', () => {
    open(setupState());
    expect(heading()).toBe('Levels');
    expect(text()).toContain('Next: list your units and the districts each one covers.');
    const items = [...fixture.nativeElement.querySelectorAll('.setup-steps button')].map(item =>
      [...(item as HTMLElement).querySelectorAll(':scope > :not([aria-hidden])')].map(label => label.textContent.trim()).join(', '));
    expect(items).toEqual(['State, Done', 'Levels, To do · Current', 'Units, To do',
      'People, To do', 'Starter forms, To do', 'Finish, To do']);
    const current = fixture.nativeElement.querySelector('[aria-current=step]') as HTMLElement;
    expect(current.textContent).toContain('To do · Current');
    const first = fixture.nativeElement.querySelector('.setup-steps button') as HTMLElement;
    expect(first.querySelector('svg')).not.toBeNull();
    const disclosure = fixture.nativeElement.querySelector('.setup-progress') as HTMLDetailsElement;
    expect(disclosure.open).toBe(false);
    expect(disclosure.querySelector('summary')?.textContent?.trim()).toBe('Step 2 of 6: Levels');
    expect(disclosure.querySelectorAll('li')).toHaveLength(6);
    disclosure.open = true;
    disclosure.querySelector('button')?.click();
    fixture.detectChanges();
    expect(disclosure.open).toBe(false);
    expect(heading()).toBe('State');
    expect(text()).toContain('Possible fires in the state already reach this workspace.');
  });

  it('saves a preset with edited Hindi labels, then lists units', () => {
    open(setupState());
    const radios = fixture.nativeElement.querySelectorAll('input[name=preset]') as NodeListOf<HTMLInputElement>;
    expect(radios).toHaveLength(2);
    expect(radios[0].checked).toBe(true);
    radios[1].click();
    fixture.detectChanges();
    expect(fixture.componentInstance.presetSlug()).toBe('circle-division-subdivision-range-section-beat');
    radios[0].click();
    fixture.detectChanges();
    const edited = fixture.nativeElement.querySelector('[aria-label="Hindi label for level 5"]') as HTMLInputElement;
    edited.value = ' बीट (वन) ';
    edited.dispatchEvent(new Event('input'));
    button('Save levels')?.click();
    const request = http.expectOne(base + '/setup/hierarchy');
    expect(request.request.body.preset).toBe('circle-division-range-beat');
    expect(request.request.body.levels).toHaveLength(5);
    expect(request.request.body.levels[4]).toEqual({ slug: 'beat', labels: { en: 'Beat', hi: 'बीट (वन)' } });
    request.flush(setupState({ steps: { ...setupState().steps, hierarchy: done } }));
    fixture.detectChanges();
    expect(heading()).toBe('Units');
    expect(document.activeElement?.id).toBe('step-heading');
    expect(text()).toContain('Levels saved.');
    http.expectOne(base + '/units').flush(unitsPage);
    fixture.detectChanges();
    expect(text()).toContain('Units of Demo State');
    expect(text()).toContain('Until you add units, the whole state is one unit and gets every case.');
  });

  it('can leave the units for later and goes on to people', () => {
    open(setupState({ steps: { ...setupState().steps, hierarchy: done } }));
    http.expectOne(base + '/units').flush(unitsPage);
    fixture.detectChanges();
    button('I will do this later')?.click();
    const skip = http.expectOne(base + '/setup/steps/units');
    expect(skip.request.body).toEqual({ status: 'skipped' });
    skip.flush(setupState({ emailEnabled: false, steps: { ...setupState().steps, hierarchy: done, units: skipped } }));
    fixture.detectChanges();
    expect(heading()).toBe('People');
    expect(text()).toContain('Units skipped.');
    http.expectOne(base + '/people').flush(peoplePage);
    fixture.detectChanges();
    // Without email the invitation form stays away.
    expect(fixture.nativeElement.querySelector('.invite-by-email')).toBeNull();
    button('Continue')?.click();
    expect(http.expectOne(base + '/setup/steps/people').request.body).toEqual({ status: 'done' });
  });

  it('resumes at the first unfinished step and keeps safe skips visible', () => {
    open(setupState({ steps: { hierarchy: done, units: skipped, people: done } }));
    http.expectOne(base + '/starter-pack').flush({ enabled: false, forms: [] });
    fixture.detectChanges();
    expect(heading()).toBe('Starter forms');
    const items = fixture.nativeElement.querySelectorAll('.setup-progress button') as NodeListOf<HTMLButtonElement>;
    expect(items[2].querySelector('small')?.textContent).toBe('Skipped');
    expect(items[3].querySelector('small')?.textContent).toBe('Done');
  });

  const pack = (status: PackForm['status'], enabled = status !== 'missing'): StarterPack => ({ enabled, forms: [
    { form: 'control-room-dispatch', title: 'Control-room dispatch', version: 1, steps: ['team_sent', 'reached_site'], status,
      assigned: status === 'missing' ? [] : ['reached_site', 'team_sent'] },
    // A workspace that had its own first report keeps it.
    { form: 'first-report', title: 'First report', version: 1, steps: ['first_report'], status: status === 'added' ? 'present' : status,
      assigned: [] },
    { form: 'manual-fire-report', title: 'Manual fire report', version: 1, steps: [], status, assigned: [] },
    { form: 'patrol-log', title: 'Patrol log', version: 1, steps: [], status, assigned: [] }
  ] });

  it('switches on the starter forms and continues', () => {
    open(setupState({ steps: { ...setupState().steps, hierarchy: done, units: done, people: done } }));
    expect(heading()).toBe('Starter forms');
    http.expectOne(base + '/starter-pack').flush(pack('missing'));
    fixture.detectChanges();
    const items = [...fixture.nativeElement.querySelectorAll('.pack-forms > li')].map(item => (item as HTMLElement).textContent.replace(/\s+/g, ' ').trim());
    expect(items).toEqual([
      'Control-room dispatch Not added Filled in at Team sent and Reached site',
      'First report Not added Filled in at First report',
      'Manual fire report Not added Records a fire reported by another source and opens a case',
      'Patrol log Not added Kept on its own, not on a workflow step']);
    expect(button('Continue')?.disabled).toBe(true);
    const enableButton = button('Switch on the starter forms');
    expect(enableButton?.disabled).toBe(false);
    enableButton?.click();
    fixture.detectChanges();
    const enable = http.expectOne(base + '/starter-pack');
    expect(enable.request.method).toBe('POST');
    enable.flush(pack('added'));
    fixture.detectChanges();
    expect(text()).toContain('The starter forms are on. Forms this workspace already had are left as they are.');
    expect(text()).toContain('Added');
    expect(button('Switch on the starter forms')).toBeUndefined();
    button('Continue')?.click();
    expect(http.expectOne(base + '/setup/steps/forms').request.body).toEqual({ status: 'done' });
  });

  it('can skip the starter forms for now', () => {
    open(setupState({ steps: { ...setupState().steps, hierarchy: done, units: done, people: done } }));
    http.expectOne(base + '/starter-pack').flush(pack('missing'));
    fixture.detectChanges();
    button('Skip for now')?.click();
    expect(http.expectOne(base + '/setup/steps/forms').request.body).toEqual({ status: 'skipped' });
  });

  it('shows starter forms that are on already', () => {
    open(setupState({ steps: { ...setupState().steps, hierarchy: done, units: done, people: done } }));
    http.expectOne(base + '/starter-pack').flush(pack('present'));
    fixture.detectChanges();
    expect(text()).toContain('In this workspace');
    expect(text()).toContain('Starter forms are on');
    expect(button('Skip for now')).toBeUndefined();
    expect(button('Continue')?.disabled).toBe(false);
  });

  it('invites an officer by email from the people step and lists masked addresses', () => {
    open(setupState({ steps: { ...setupState().steps, hierarchy: done, units: done } }));
    expect(heading()).toBe('People');
    http.expectOne(base + '/people').flush(peoplePage);
    http.expectOne(base + '/invitations').flush({ invitations: [] });
    http.expectOne(base + '/setup/units').flush({ units: [
      { depth: 0, code: 'DS', name: 'Demo State', path: 'ds' }, { depth: 1, code: 'C1', name: 'North Circle', path: 'ds.c1' }] });
    fixture.detectChanges();
    const form = fixture.nativeElement.querySelector('.invite-form') as HTMLFormElement;
    (form.querySelector('[name=email]') as HTMLInputElement).value = 'division.officer@example.invalid';
    expect(document.getElementById('invite-role')?.textContent).toContain('Field staff');
    choose('invite-role', 'Division officer');
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    fixture.detectChanges();
    expect(text()).toContain('Choose a unit.');
    expect(document.getElementById('invite-unit')?.getAttribute('aria-invalid')).toBe('true');
    choose('invite-unit', 'North Circle ( C1)');
    expect(document.getElementById('invite-unit')?.textContent?.startsWith('North Circle')).toBe(true);
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    const invite = http.expectOne(base + '/invitations');
    expect(invite.request.method).toBe('POST');
    expect(invite.request.body).toEqual({ email: 'division.officer@example.invalid', role: 'division_officer', unitPath: 'ds.c1' });
    invite.flush({ id: '1', emailStatus: 'pending' }, { status: 201, statusText: 'Created' });
    http.expectOne(base + '/invitations').flush({ invitations: [{ id: '1', email: 'd…@example.invalid',
      role: 'division_officer', unitPath: 'ds.c1', unitName: 'North Circle', expiresAt: '2026-12-09T00:00:00Z', emailStatus: 'sent' }] });
    fixture.detectChanges();
    expect(text()).toContain('d…@example.invalid');
    expect(text()).toContain('Email sent');
    const row = fixture.nativeElement.querySelector('.invite-table tbody tr') as HTMLElement;
    expect(row.textContent).toContain('Division officer');
    expect(row.querySelector('button')?.getAttribute('aria-label')).toBe('Revoke invitation for d…@example.invalid');
    expect(text()).not.toContain('division.officer@example.invalid');
  });

  it('finishes and hands over to the map', () => {
    open(setupState({ steps: { ...setupState().steps, hierarchy: done, units: skipped, people: done, forms: skipped } }));
    expect(heading()).toBe('Finish');
    expect(text()).toContain('Map files, a NASA key, email and the GIS link are optional.');
    expect(text()).toContain('The map shows possible fires in your state from fimra.cloud.');
    const finished = vi.fn();
    fixture.componentInstance.finished.subscribe(finished);
    button('Finish and open the map')?.click();
    http.expectOne(base + '/setup/finish').flush(setupState({ finishedAt: '2026-11-25T05:00:00Z' }));
    expect(finished).toHaveBeenCalledOnce();
  });
});
