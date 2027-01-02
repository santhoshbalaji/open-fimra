import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth';
import { WEB_CONFIG } from './config';
import { stubLayoutApis } from './overlay-testing';
import { ConfirmDialog } from './ui/confirm-dialog';
import { Units, type ListedUnit, type UnitsPage } from './units';
import { WorkspaceService } from './workspace';

const url = 'https://api.test/api/v1/workspaces/demo/units';
const unit = (changes: Partial<ListedUnit>): ListedUnit => ({
  id: '1', depth: 0, code: 'DS', name: 'Demo State', path: 'ds', parentPath: '', districts: [], people: 1, openCases: 0, mapped: false,
  ...changes
});
const state = unit({});
const hill = unit({ id: '2', depth: 1, code: '', name: 'Hill Division', path: 'ds.hill_division', parentPath: 'ds', districts: ['North Hills'], people: 0 });
const page = (changes: Partial<UnitsPage> = {}): UnitsPage => ({
  state: 'Demo State', maxRows: 500, districts: ['Middle Vale', 'North Hills'],
  levels: [{ depth: 0, slug: 'state', labels: { en: 'State' } }, { depth: 1, slug: 'division', labels: { en: 'Division' } },
    { depth: 2, slug: 'range', labels: { en: 'Range' } }],
  units: [state, hill], ...changes
});

describe('Units', () => {
  let fixture: ComponentFixture<Units>;
  let http: HttpTestingController;
  const confirm = vi.fn(async () => true);
  const element = () => fixture.nativeElement as HTMLElement;
  const text = () => element().textContent as string;
  const button = (label: string) => [...element().querySelectorAll('button')].find(item => item.textContent.trim() === label)!;
  const settle = async () => {
    for (let i = 0; i < 3; i++) await fixture.whenStable();
    fixture.detectChanges();
  };
  const load = (data = page()) => {
    fixture.detectChanges();
    http.expectOne(url).flush(data);
    fixture.detectChanges();
  };

  beforeEach(() => {
    stubLayoutApis();
    TestBed.configureTestingModule({ imports: [Units], providers: [
      provideHttpClient(), provideHttpClientTesting(),
      { provide: AuthService, useValue: { sessionEnded: vi.fn() } },
      { provide: ConfirmDialog, useValue: { open: confirm } },
      { provide: WorkspaceService, useValue: { current: signal({ slug: 'demo' }) } },
      { provide: WEB_CONFIG, useValue: { apiBaseUrl: 'https://api.test/' } }
    ] });
    fixture = TestBed.createComponent(Units);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    fixture.destroy();
    http.verify();
    confirm.mockClear();
  });

  it('lists units with their level and districts', () => {
    load();
    const rows = [...element().querySelectorAll('.units-list tbody tr')].map(row => (row as HTMLElement).textContent.replace(/\s+/g, ' ').trim());
    expect(rows[0]).toContain('Demo State State');
    expect(rows[1]).toContain('Hill Division Division');
    expect(rows[1]).toContain('North Hills');
    // The state itself cannot be closed.
    expect(element().querySelector('[aria-label="Close Demo State"]')).toBeNull();
    expect(element().querySelector('[aria-label="Close Hill Division"]')).not.toBeNull();
  });

  it('adds one unit under its parent with the districts ticked', async () => {
    load();
    button('Add unit').click();
    fixture.detectChanges();
    const form = element().querySelector('section form') as HTMLFormElement;
    (form.elements.namedItem('name') as HTMLInputElement).value = 'Vale Range';
    (form.elements.namedItem('level') as HTMLSelectElement).value = 'range';
    (form.elements.namedItem('parent') as HTMLSelectElement).value = 'ds.hill_division';
    (form.querySelector('input[value="Middle Vale"]') as HTMLInputElement).checked = true;
    form.requestSubmit();
    const add = http.expectOne(url);
    expect(add.request.method).toBe('POST');
    expect(add.request.body).toEqual({ name: 'Vale Range', level: 'range', parent: 'ds.hill_division', districts: 'Middle Vale' });
    add.flush(page());
    await settle();
    expect(text()).toContain('Vale Range added.');
  });

  it('checks pasted rows, shows problems and adds the good ones', async () => {
    load();
    button('Add from Excel').click();
    fixture.detectChanges();
    const form = element().querySelector('section form') as HTMLFormElement;
    (form.elements.namedItem('text') as HTMLTextAreaElement).value = 'Hill One\tRange\tHill Division\tNorth Hills\nLost\tRange\tNowhere\t';
    form.requestSubmit();
    const check = http.expectOne(url + '/check');
    expect(check.request.body).toEqual({ text: 'Hill One\tRange\tHill Division\tNorth Hills\nLost\tRange\tNowhere' });
    check.flush({ rows: [{ row: 2, name: 'Hill One', level: 'Range', parent: 'Hill Division', problems: [] },
      { row: 3, name: 'Lost', level: 'Range', parent: 'Nowhere', problems: ['No unit called Nowhere. Add it first, or check the spelling.'] }] });
    await settle();
    expect(text()).toContain('1 of 2 rows are ready to add.');
    expect(element().querySelector('.checked-rows .has-problems')?.textContent).toContain('No unit called Nowhere.');
    button('Add 1 unit').click();
    const batch = http.expectOne(url + '/batch');
    expect(batch.request.body).toEqual(check.request.body);
    batch.flush({ ...page(), skipped: [{ row: 3, name: 'Lost', level: 'Range', parent: 'Nowhere', problems: ['No unit called Nowhere. Add it first, or check the spelling.'] }] });
    await settle();
    expect(text()).toContain('1 unit added.');
    expect(text()).toContain('Row 3: No unit called Nowhere.');
  });

  it('closes a unit after asking', async () => {
    load();
    (element().querySelector('[aria-label="Close Hill Division"]') as HTMLButtonElement).click();
    await settle();
    expect(confirm).toHaveBeenCalledOnce();
    const close = http.expectOne(url + '/2/close');
    expect(close.request.method).toBe('POST');
    close.flush(page({ units: [state] }));
    await settle();
    expect(text()).toContain('Hill Division closed.');
    expect(text()).toContain('Only the state so far.');
  });

  it('offers the district list of a state when none is loaded', async () => {
    load(page({ districts: [] }));
    expect(text()).toContain('The district list of the state is not loaded');
    button('Load the district list').click();
    http.expectOne('https://api.test/api/v1/setup/states').flush({ states: [{ code: '97', name: 'Demo State' }] });
    await settle();
    (element().querySelector('[hlmAlert] form') as HTMLFormElement).requestSubmit();
    const districts = http.expectOne(url + '/districts');
    expect(districts.request.body).toEqual({ stateCode: '97' });
    districts.flush(page());
    await settle();
    expect(text()).toContain('District list loaded.');
  });
});
