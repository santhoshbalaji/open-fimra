import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WEB_CONFIG } from './config';
import { FireDataCard } from './fire-data';
import { FireDataNote, type FireDataStatus } from './fire-data-note';
import { WorkspaceService } from './workspace';

const url = 'https://api.test/api/v1/workspaces/demo/fire-data';
const status = (changes: Partial<FireDataStatus> = {}): FireDataStatus => ({
  available: true, on: true, newestAt: '2027-01-03T05:00:00Z', checkedAt: '2027-01-03T06:00:00Z', failedAt: null,
  late: false, lateAfterMinutes: 30, canChange: true, ...changes
});

describe('Fire data from fimra.cloud', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [
      provideHttpClient(), provideHttpClientTesting(),
      { provide: WorkspaceService, useValue: { current: signal({ slug: 'demo', kind: 'state' }) } },
      { provide: WEB_CONFIG, useValue: { apiBaseUrl: 'https://api.test/' } }
    ] });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('shows a note with a clock only while the data is late', () => {
    vi.useFakeTimers();
    const fixture = TestBed.createComponent(FireDataNote);
    fixture.detectChanges();
    vi.advanceTimersByTime(0);
    http.expectOne(url).flush(status());
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.fire-data-late')).toBeNull();
    fixture.componentInstance.status.set(status({ late: true }));
    fixture.detectChanges();
    const note = fixture.nativeElement.querySelector('.fire-data-late') as HTMLElement;
    expect(note.getAttribute('role')).toBe('status');
    expect(note.querySelector('svg')).not.toBeNull();
    expect(note.textContent).toContain('Fire data from fimra.cloud is late.');
    fixture.componentInstance.status.set(status({ late: true, on: false }));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.fire-data-late')).toBeNull();
    // It asks again every five minutes.
    vi.advanceTimersByTime(5 * 60_000);
    http.expectOne(url).flush(status({ late: true }));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.fire-data-late')).not.toBeNull();
    fixture.destroy();
    vi.useRealTimers();
  });

  it('turns fire data off with one switch', async () => {
    const fixture = TestBed.createComponent(FireDataCard);
    fixture.detectChanges();
    http.expectOne(url).flush(status({ late: true }));
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    expect(element.textContent).toContain('The data is more than 30 minutes old.');
    (element.querySelector('button') as HTMLButtonElement).click();
    const change = http.expectOne(url);
    expect(change.request.method).toBe('PUT');
    expect(change.request.body).toEqual({ on: false });
    change.flush(status({ on: false }));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(element.textContent).toContain('Off: no request goes to fimra.cloud.');
    expect(element.querySelector('button')?.textContent).toContain('Turn on fire data from fimra.cloud');
    fixture.destroy();
  });
});
