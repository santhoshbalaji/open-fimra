import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { LeadChooser } from './lead-chooser';

describe('Lead chooser', () => {
  const url = '/api/v1/workspaces/demo/alerts/9';
  function render(people: object[]) {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    const fixture = TestBed.createComponent(LeadChooser);
    fixture.componentRef.setInput('url', url);
    fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    http.expectOne(url + '/lead').flush(people);
    fixture.detectChanges();
    return { fixture, http, el: fixture.nativeElement as HTMLElement };
  }

  it('lists people on duty first, then units asked for help, then the unit, and saves the person with a note', () => {
    const { fixture, http, el } = render([
      { id: '3', name: 'C. Example', kind: 'unit', group: '', role: 'Forester', unit: 'Range 1', openCases: 0 },
      { id: '1', name: 'A. Example', kind: 'duty', group: '', role: 'Beat guard', unit: 'Beat 08', openCases: 2 },
      { id: '2', name: 'B. Example', kind: 'help', group: '', role: 'Forester', unit: 'Range 2', openCases: 0 }
    ]);
    expect(Array.from(el.querySelectorAll('legend'), legend => legend.textContent)).toEqual(['On duty now', 'Units asked for help', 'Everyone in the unit']);
    expect(el.textContent).not.toContain('Nobody is on the duty list');
    const saved = vi.fn();
    fixture.componentInstance.saved.subscribe(saved);
    el.querySelectorAll<HTMLInputElement>('input[type=radio]')[0].click();
    const note = el.querySelector('textarea')!;
    note.value = 'Relieve at the ridge';
    note.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    const request = http.expectOne(url + '/lead');
    expect(request.request.body).toEqual({ userId: '1', note: 'Relieve at the ridge' });
    request.flush({ id: '1', name: 'A. Example', note: 'Relieve at the ridge', at: '2027-01-01T10:00:00Z', by: 'D. Example' });
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({ name: 'A. Example' }));
  });

  it('shows the unit’s people when nobody is on duty, and searches by name or unit', () => {
    const { fixture, el } = render([
      { id: '3', name: 'C. Example', kind: 'unit', group: '', role: 'Forester', unit: 'Range 1', openCases: 0 },
      { id: '4', name: 'D. Example', kind: 'unit', group: '', role: 'Beat guard', unit: 'Beat 02', openCases: 0 }
    ]);
    expect(el.textContent).toContain('Nobody is on the duty list now');
    const search = el.querySelector<HTMLInputElement>('input[type=search]')!;
    search.value = 'beat 02';
    search.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(Array.from(el.querySelectorAll('.person strong'), name => name.textContent)).toEqual(['D. Example']);
  });
});
