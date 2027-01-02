import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth';
import { WEB_CONFIG } from './config';
import { OfficialMessage } from './official-message';
import { ShellNavigation } from './shell-navigation';
import { WorkspaceService } from './workspace';

const url = 'https://api.test/api/v1/workspaces/demo/official-messages';

describe('OfficialMessage', () => {
  let http: HttpTestingController;
  const go = vi.fn();

  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [OfficialMessage], providers: [
      provideHttpClient(), provideHttpClientTesting(),
      { provide: AuthService, useValue: { sessionEnded: vi.fn() } },
      { provide: ShellNavigation, useValue: { go } },
      { provide: WorkspaceService, useValue: { current: signal({ slug: 'demo' }) } },
      { provide: WEB_CONFIG, useValue: { apiBaseUrl: 'https://api.test/' } }
    ] });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('adds a message with its source and number and shows the case it joined', async () => {
    const fixture = TestBed.createComponent(OfficialMessage);
    fixture.detectChanges();
    http.expectOne(url).flush({ sources: [{ id: 'fsi', label: 'Forest Survey of India' }], districts: ['Middle Vale', 'North Hills'] });
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const form = element.querySelector('form') as HTMLFormElement;
    const set = (name: string, value: string) => { (form.elements.namedItem(name) as HTMLInputElement).value = value; };
    set('number', ' FSI-0042 ');
    set('receivedAt', '2026-12-30T10:30');
    set('district', 'North Hills');
    set('latitude', '-30.2');
    set('longitude', '40.3');
    form.requestSubmit();
    const save = http.expectOne(url);
    expect(save.request.method).toBe('POST');
    expect(save.request.body).toEqual({ source: 'fsi', number: 'FSI-0042', receivedAt: new Date('2026-12-30T10:30').toISOString(),
      latitude: -30.2, longitude: 40.3, district: 'North Hills', place: '' });
    save.flush({ alertId: '12', incidentId: '4', joined: true, source: 'Forest Survey of India', number: 'FSI-0042' });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(element.textContent).toContain('Joined case #12');
    expect(element.textContent).toContain('Forest Survey of India message FSI-0042');
    ([...element.querySelectorAll('button')].find(item => item.textContent.trim() === 'Open the case') as HTMLButtonElement).click();
    expect(go).toHaveBeenCalledWith('/cases', { alert: '12' });
    fixture.destroy();
  });
});
