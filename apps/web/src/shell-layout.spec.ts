import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShellLayout } from './shell-layout';

describe('ShellLayout', () => {
  function viewport(width: number, height: number): void {
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('innerHeight', height);
    window.dispatchEvent(new Event('resize'));
  }

  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [1920, 1080, false],
    [1366, 768, false],
    [1024, 768, false],
    [768, 1024, true],
    [390, 844, true],
    [844, 390, true]
  ])('treats %s × %s as a phone: %s', (width, height, phone) => {
    viewport(width, height);
    TestBed.configureTestingModule({ providers: [ShellLayout] });
    expect(TestBed.inject(ShellLayout).phone()).toBe(phone);
  });

  it('follows the viewport', () => {
    viewport(1366, 768);
    TestBed.configureTestingModule({ providers: [ShellLayout] });
    const layout = TestBed.inject(ShellLayout);
    viewport(390, 844);
    expect(layout.phone()).toBe(true);
  });
});
