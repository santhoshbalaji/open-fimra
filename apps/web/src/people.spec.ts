import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth';
import { WEB_CONFIG } from './config';
import { People, type PeoplePage, type Person } from './people';
import { stubLayoutApis } from './overlay-testing';
import { ConfirmDialog } from './ui/confirm-dialog';
import { WorkspaceService } from './workspace';

const url = 'https://api.test/api/v1/workspaces/demo/people';
const admin: Person = {
  id: 'a0000000-0000-4000-8000-000000000001', name: 'Demo State Admin', userId: 'state.admin', phone: null, stopped: false,
  lastSeenAt: '2027-01-02T08:00:00Z', self: true,
  roles: [{ role: 'state_admin', label: 'State administrator', unitPath: 'ds', unitName: 'Demo State', level: 'State' }]
};
const ranger: Person = {
  id: 'a0000000-0000-4000-8000-000000000002', name: 'Asha Example', userId: 'asha.example', phone: '98765 43210', stopped: false,
  lastSeenAt: null, self: false,
  roles: [{ role: 'range_officer', label: 'Range officer', unitPath: 'ds.c1.d1.r1', unitName: 'Range 1', level: 'Range' }]
};
const guard: Person = {
  id: 'a0000000-0000-4000-8000-000000000003', name: 'Bina Example', userId: 'bina.example', phone: null, stopped: true,
  lastSeenAt: '2027-01-01T08:00:00Z', self: false,
  roles: [{ role: 'field_staff', label: 'Field staff', unitPath: 'ds.c1.d2.r3.b07', unitName: 'Beat 07', level: 'Beat' }]
};
const page = (changes: Partial<PeoplePage> = {}): PeoplePage => ({
  people: [admin, ranger, guard], accounts: true, activeAdmins: 1, maxRows: 500,
  roles: [{ slug: 'state_admin', label: 'State administrator' }, { slug: 'range_officer', label: 'Range officer' },
    { slug: 'field_staff', label: 'Field staff' }],
  units: [{ path: 'ds', code: 'DS', name: 'Demo State', level: 'State', depth: 0 },
    { path: 'ds.c1.d1', code: 'D1', name: 'Hill Division', level: 'Division', depth: 2 },
    { path: 'ds.c1.d1.r1', code: 'R1', name: 'Range 1', level: 'Range', depth: 3 }],
  ...changes
});

describe('People', () => {
  let fixture: ComponentFixture<People>;
  let http: HttpTestingController;
  const confirm = vi.fn(async () => true);
  const element = () => fixture.nativeElement as HTMLElement;
  const text = () => element().textContent as string;
  const button = (label: string) => [...element().querySelectorAll('button')].find(item => item.textContent.trim() === label)!;
  const rows = () => [...element().querySelectorAll('.people-list tbody tr')].map(row => (row as HTMLElement).textContent);
  const settle = async () => {
    for (let i = 0; i < 3; i++) await fixture.whenStable();
    fixture.detectChanges();
  };
  const load = (data = page()) => {
    fixture.detectChanges();
    http.expectOne(url).flush(data);
    fixture.detectChanges();
  };
  const submit = (selector: string, values: Record<string, string>) => {
    const form = element().querySelector(selector) as HTMLFormElement;
    for (const [name, value] of Object.entries(values)) {
      (form.elements.namedItem(name) as HTMLInputElement).value = value;
    }
    form.requestSubmit();
  };

  beforeEach(() => {
    stubLayoutApis();
    TestBed.configureTestingModule({ imports: [People], providers: [
      provideHttpClient(), provideHttpClientTesting(),
      { provide: AuthService, useValue: { sessionEnded: vi.fn() } },
      { provide: ConfirmDialog, useValue: { open: confirm } },
      { provide: WorkspaceService, useValue: { current: signal({ slug: 'demo' }) } },
      { provide: WEB_CONFIG, useValue: { apiBaseUrl: 'https://api.test/' } }
    ] });
    fixture = TestBed.createComponent(People);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    fixture.destroy();
    http.verify();
    confirm.mockClear();
  });

  it('lists people with their sign-in state, and filters them', () => {
    load();
    expect(rows()).toHaveLength(3);
    expect(rows()[1]).toContain('Has not signed in yet');
    expect(rows()[2]).toContain('Stopped');
    expect(rows()[0]).toContain('Your account');
    expect(rows()[0]).not.toContain('Reset password');
    expect(text()).toContain('You are the only state administrator.');

    const [role, unit] = [...element().querySelectorAll('select')];
    role.value = 'range_officer';
    role.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(rows()).toEqual([expect.stringContaining('Asha Example')]);
    role.value = '';
    role.dispatchEvent(new Event('change'));
    unit.value = 'ds.c1.d1';
    unit.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(rows()).toEqual([expect.stringContaining('Asha Example')]);
    unit.value = '';
    unit.dispatchEvent(new Event('change'));
    const search = element().querySelector('input[type="search"]') as HTMLInputElement;
    search.value = 'beat 07';
    search.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(rows()).toEqual([expect.stringContaining('Bina Example')]);
  });

  it('says where accounts are managed when the API does not manage them', () => {
    load(page({ accounts: false, activeAdmins: 2 }));
    expect(text()).toContain('Accounts are managed in the sign-in server');
    expect(button('Add person')).toBeUndefined();
    expect(rows()[1]).not.toContain('Reset password');
  });

  it('adds a person and shows the first password once, on a slip', async () => {
    load();
    button('Add person').click();
    fixture.detectChanges();
    submit('form', { name: 'Chandra Example', userId: '', role: 'field_staff', unitPath: 'ds.c1.d1.r1', phone: '' });
    const request = http.expectOne({ url, method: 'POST' });
    expect(request.request.body).toEqual({ name: 'Chandra Example', userId: '', role: 'field_staff', unitPath: 'ds.c1.d1.r1', phone: '' });
    request.flush({ person: { ...ranger, name: 'Chandra Example', userId: 'chandra.example' }, password: 'k7mp-2wqa-9tcx' });
    await settle();
    http.expectOne(url).flush(page());
    fixture.detectChanges();
    const slip = element().querySelector('.slip') as HTMLElement;
    expect(slip.textContent).toContain('chandra.example');
    expect(slip.textContent).toContain('k7mp-2wqa-9tcx');
    expect(slip.textContent).toContain('Range 1');
    expect(text()).toContain('These passwords are shown only once.');
    button('Close').click();
    fixture.detectChanges();
    expect(element().querySelector('.slip')).toBeNull();
  });

  it('shows the problems of a new person in plain words', async () => {
    load();
    button('Add person').click();
    fixture.detectChanges();
    submit('form', { name: 'Asha Again', userId: 'asha.example' });
    http.expectOne({ url, method: 'POST' }).flush({ error: 'x', problems: ['This user ID is used already. Leave it empty to get a new one.'] },
      { status: 422, statusText: 'Unprocessable' });
    await settle();
    http.expectOne(url).flush(page());
    fixture.detectChanges();
    expect(text()).toContain('This user ID is used already.');
    expect(element().querySelector('.slip')).toBeNull();
  });

  it('checks pasted rows and adds only the good ones', async () => {
    load();
    button('Add from Excel').click();
    fixture.detectChanges();
    submit('form', { text: 'Dev Example\t\tField staff\tR1\nNobody\t\tRanger\tNowhere' });
    const check = http.expectOne({ url: url + '/check', method: 'POST' });
    expect(check.request.body).toEqual({ text: 'Dev Example\t\tField staff\tR1\nNobody\t\tRanger\tNowhere' });
    check.flush({ rows: [
      { row: 2, name: 'Dev Example', userId: 'dev.example', role: 'field_staff', unitPath: 'ds.c1.d1.r1', unitName: 'Range 1', phone: '', problems: [] },
      { row: 3, name: 'Nobody', userId: 'nobody', role: '', unitPath: '', unitName: '', phone: '', problems: ['No unit has this name or code.'] }
    ] });
    await settle();
    expect(text()).toContain('1 of 2 rows are ready to add.');
    expect(element().querySelector('.checked-rows tr.has-problems')?.textContent).toContain('No unit has this name or code.');
    button('Add 1 person').click();
    const batch = http.expectOne({ url: url + '/batch', method: 'POST' });
    expect(batch.request.body).toEqual({ rows: [{ name: 'Dev Example', userId: 'dev.example', role: 'field_staff', unitPath: 'ds.c1.d1.r1', phone: '' }] });
    batch.flush({ added: [{ person: { ...ranger, name: 'Dev Example', userId: 'dev.example' }, password: 'abcd-efgh-jkmn' }], skipped: [] });
    await settle();
    http.expectOne(url).flush(page());
    fixture.detectChanges();
    expect(element().querySelectorAll('.slip')).toHaveLength(1);
    expect(text()).toContain('abcd-efgh-jkmn');
  });

  it('resets a password after asking, and stops and starts accounts', async () => {
    load();
    button('Reset password').click();
    await settle();
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ heading: 'Reset the password of Asha Example?' }));
    http.expectOne({ url: url + '/' + ranger.id + '/reset', method: 'POST' }).flush({ password: 'pqrs-tuvw-xyz2' });
    await settle();
    http.expectOne(url).flush(page());
    fixture.detectChanges();
    expect(element().querySelector('.slip')?.textContent).toContain('pqrs-tuvw-xyz2');

    confirm.mockResolvedValueOnce(false);
    button('Stop').click();
    await settle();
    http.expectNone(url + '/' + ranger.id + '/stop');

    button('Start').click();
    await settle();
    http.expectOne({ url: url + '/' + guard.id + '/start', method: 'POST' }).flush(guard);
    await settle();
    http.expectOne(url).flush(page());
  });
});
