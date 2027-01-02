import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth';
import { Bootstrap, slugFrom } from './bootstrap';
import { WEB_CONFIG } from './config';
import { WorkspaceService } from './workspace';

describe('Bootstrap', () => {
  let fixture: ComponentFixture<Bootstrap>;
  let http: HttpTestingController;
  const reload = vi.fn();
  const field = (name: string) => fixture.nativeElement.querySelector(`[name=${name}]`) as HTMLInputElement;
  const type = (name: string, value: string) => {
    field(name).value = value;
    field(name).dispatchEvent(new Event('input'));
    fixture.detectChanges();
  };

  beforeEach(() => {
    reload.mockReset();
    TestBed.configureTestingModule({ imports: [Bootstrap], providers: [
      provideHttpClient(), provideHttpClientTesting(),
      { provide: AuthService, useValue: { sessionEnded: vi.fn() } },
      { provide: WorkspaceService, useValue: { reload } },
      { provide: WEB_CONFIG, useValue: { apiBaseUrl: 'https://api.test/' } }
    ] });
    fixture = TestBed.createComponent(Bootstrap);
    http = TestBed.inject(HttpTestingController);
    fixture.detectChanges();
  });

  const states = (list: { code: string; name: string }[]) => {
    http.expectOne('https://api.test/api/v1/setup/states').flush({ states: list });
    fixture.detectChanges();
  };

  it('chooses the state from the Fire Map list and names the workspace after it', () => {
    states([{ code: '97', name: 'Demo State' }, { code: '98', name: 'Other State' }]);
    expect(field('stateCode')).toBeNull();
    const choice = fixture.nativeElement.querySelector('#state-choice') as HTMLSelectElement;
    choice.value = '97';
    choice.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    type('setupCode', 'ABCD-EFGH-JKMN-PQRS');
    (fixture.nativeElement.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    const request = http.expectOne('https://api.test/api/v1/setup/bootstrap');
    expect(request.request.body).toMatchObject({ workspaceName: 'Demo State', workspaceSlug: 'demo-state', stateCode: '97' });
    request.flush({}, { status: 201, statusText: 'Created' });
  });

  afterEach(() => {
    for (const request of http.match('https://api.test/api/v1/setup/states')) request.flush({ states: [] });
    http.verify();
  });

  it('makes a web address from the workspace name until it is edited', () => {
    expect(slugFrom('  Demo State — Forest Dept. ')).toBe('demo-state-forest-dept');
    type('workspaceName', 'Demo State');
    expect(field('workspaceSlug').value).toBe('demo-state');
    type('workspaceSlug', 'demo');
    type('workspaceName', 'Another name');
    expect(field('workspaceSlug').value).toBe('demo');
  });

  it('offers state mode only and says why national mode is off', () => {
    const national = fixture.nativeElement.querySelector('input[value=national]') as HTMLInputElement;
    expect(national.disabled).toBe(true);
    expect((fixture.nativeElement.querySelector('input[value=state]') as HTMLInputElement).checked).toBe(true);
    expect(national.closest('label')?.textContent).toContain('Not available yet');
    expect(document.getElementById(national.getAttribute('aria-describedby') ?? '')?.textContent)
      .toContain('Phase 1 supports one state per installation');
  });

  it('hides the setup code until it is shown', () => {
    const code = field('setupCode');
    const toggle = fixture.nativeElement.querySelector('[aria-controls=setup-code]') as HTMLButtonElement;
    expect(code.type).toBe('password');
    expect(toggle.textContent.replace(/\s+/g, ' ').trim()).toBe('Show setup code');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    toggle.click();
    fixture.detectChanges();
    expect(code.type).toBe('text');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
  });

  it('claims the install with the setup code and reloads the profile', () => {
    states([]);
    type('setupCode', ' abcd-efgh-jkmn-pqrs ');
    type('workspaceName', 'Demo State');
    type('stateCode', 'DS');
    (fixture.nativeElement.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    const request = http.expectOne('https://api.test/api/v1/setup/bootstrap');
    expect(request.request.body).toEqual({
      setupCode: 'abcd-efgh-jkmn-pqrs', mode: 'state', workspaceName: 'Demo State', workspaceSlug: 'demo-state', stateCode: 'DS'
    });
    request.flush({ workspace: { slug: 'demo-state', name: 'Demo State' } }, { status: 201, statusText: 'Created' });
    expect(reload).toHaveBeenCalledOnce();
  });

  it('shows the reason when the code is wrong', () => {
    states([]);
    type('setupCode', 'WRONG-CODE-0000-0000');
    type('workspaceName', 'Demo State');
    type('stateCode', 'DS');
    (fixture.nativeElement.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    http.expectOne('https://api.test/api/v1/setup/bootstrap')
      .flush({ error: 'The setup code is not correct.' }, { status: 403, statusText: 'Forbidden' });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[role=alert]').textContent).toContain('The setup code is not correct.');
    expect(reload).not.toHaveBeenCalled();
  });
});
