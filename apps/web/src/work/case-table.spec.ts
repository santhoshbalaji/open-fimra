import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../auth';
import { WEB_CONFIG } from '../config';
import { ShellNavigation } from '../shell-navigation';
import { WorkspaceService } from '../workspace';
import { CaseTable } from './case-table';

describe('Cases table', () => {
  afterEach(() => vi.useRealTimers());
  const panel = { unit: null, trail: [], hotspots: 0, steady: 0, lastSeen: null, largeFires: 0, open: 3, late: 1,
    buckets: { due_now: 1, due_now_late: 1, needs_unit: 1, waiting_report: 1, waiting_review: 0 },
    units: [{ path: 'ds.c1', name: 'West Circle', level: 'Circle', open: 3, late: 1, large: 0, hotspots: 0 }], cases: [], since: null,
    newCasesTo: 'range', outsidePictures: true };
  const row = (id: string, due: string, extra = {}) => ({ id, detection_id: id, status: 'new', step_label: 'New', step_time: '', overdue: false,
    due_at: due, next_step: 'acknowledged', next_action: 'Next step: Acknowledged', queue: 'unit', forest_class: 'inside', observed_at: 0,
    beat_name: 'Beat 05', range_name: 'Range 2', division_name: 'Hill Division', incident_hotspots: 4, ...extra });

  async function render(url = '/cases?workspace=demo') {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-01T09:00:00Z'));
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting(),
      provideRouter([{ path: '**', children: [] }]), ShellNavigation,
      { provide: WEB_CONFIG, useValue: { apiBaseUrl: 'https://api.test' } },
      { provide: AuthService, useValue: { sessionEnded: vi.fn() } },
      { provide: WorkspaceService, useValue: { current: signal({ slug: 'demo', name: 'Demo State' }), deny: vi.fn() } }] });
    await TestBed.inject(Router).navigateByUrl(url);
    const fixture = TestBed.createComponent(CaseTable);
    fixture.detectChanges();
    TestBed.tick();
    const http = TestBed.inject(HttpTestingController);
    http.expectOne(request => request.url.includes('/work?')).flush(panel);
    return { fixture, http, el: fixture.nativeElement as HTMLElement };
  }

  it('lists open cases due first with the work lists as tabs, the same counts as the map and a link to the map', async () => {
    const { fixture, http, el } = await render();
    const request = http.expectOne(request => request.url.endsWith('/alerts'));
    expect(request.request.params.get('sort')).toBe('due');
    expect(request.request.params.get('group')).toBe('active');
    expect(request.request.params.has('bucket')).toBe(false);
    request.flush({ items: [row('258', '2027-01-01T08:00:00Z', { lead: null }), row('256', '2027-01-01T09:24:00Z', { lead: { name: 'C. Example' } })], counts: {}, canReview: false });
    fixture.detectChanges();
    expect(Array.from(el.querySelectorAll('.tabs button'), tab => tab.textContent!.trim().replace(/\s+/g, ' ')))
      .toEqual(['All (3)', 'Due now (1)', 'Needs a unit (1)', 'Waiting for a report (1)', 'Waiting for review (0)']);
    const [late, soon] = Array.from(el.querySelectorAll('tbody tr'));
    expect(late.classList).toContain('late');
    expect(late.querySelector('.due')?.textContent).toContain('Late by 1 hr');
    expect(late.textContent).toContain('Case 258 · Beat 05');
    expect(late.textContent).toContain('Accept the case');
    expect(late.textContent).toContain('Nobody chosen yet');
    expect(soon.classList).not.toContain('late');
    expect(soon.querySelector('.due')?.textContent).toContain('Due in 24 min');
    expect(soon.textContent).toContain('C. Example');
    expect(soon.querySelector('a')?.getAttribute('href')).toBe('/map?workspace=demo&alert=256');
  });

  it('asks for one work list and unit at a time', async () => {
    const { http } = await render('/cases?workspace=demo&work=needs_unit&unitPath=ds.c1');
    const request = http.expectOne(request => request.url.endsWith('/alerts'));
    expect(request.request.params.get('bucket')).toBe('needs_unit');
    expect(request.request.params.get('unitPath')).toBe('ds.c1');
    request.flush({ items: [], counts: {}, canReview: false });
  });
});
