import { casePlace, nextWords } from '../cases';
import { describe, expect, it } from 'vitest';
import { actionWords, caseMessage, clock, dueWords, pastPeriods, pixelOutline, readWindow, seasonOf, windowBounds } from './work';

describe('work helpers', () => {
  const now = new Date('2027-03-18T09:00:00Z');

  it('reads only known windows', () => {
    expect(readWindow('7d')).toBe('7d');
    expect(readWindow('month:2027-02')).toBe('month:2027-02');
    expect(readWindow('month:2027-13')).toBe('24h');
    expect(readWindow(null)).toBe('24h');
  });

  it('runs a season from 1 November to 30 June in India', () => {
    expect(seasonOf(new Date('2026-10-31T18:29:00Z'))).toBe(2025);
    expect(seasonOf(new Date('2026-10-31T18:30:00Z'))).toBe(2026);
    expect(windowBounds('season', now)).toEqual({ from: new Date('2026-10-31T18:30:00Z'), to: now });
    expect(windowBounds('season:2025', now)).toEqual({ from: new Date('2025-10-31T18:30:00Z'), to: new Date('2026-06-30T18:30:00Z') });
  });

  it('cuts a month at now and at its last day', () => {
    expect(windowBounds('month:2027-02', now)).toEqual({ from: new Date('2027-01-31T18:30:00Z'), to: new Date('2027-02-28T18:30:00Z') });
    expect(windowBounds('month:2027-03', now).to).toEqual(now);
    expect(windowBounds('24h', now).from).toEqual(new Date('2027-03-17T09:00:00Z'));
  });

  it('offers only past seasons and months the server holds', () => {
    expect(pastPeriods('2026-12-20T00:00:00Z', now)).toEqual({ seasons: [], months: ['2027-03', '2027-02', '2027-01', '2026-12'] });
    expect(pastPeriods('2025-12-01T00:00:00Z', now).seasons).toEqual([2025]);
    expect(pastPeriods(null, now)).toEqual({ seasons: [], months: [] });
  });

  it('always says when a case is due, late or not', () => {
    const at = now.getTime();
    expect(dueWords('2027-03-18T08:36:00Z', at)).toEqual({ late: true, words: 'Late by 24 min', at: 'Due 14:06 IST' });
    expect(dueWords('2027-03-18T10:12:00Z', at)?.words).toBe('Due in 1 hr 12 min');
    expect(dueWords('2027-03-18T11:00:00Z', at)?.words).toBe('Due in 2 hr');
    expect(dueWords(null, at)).toBeNull();
    expect(clock('2027-03-18T08:36:00Z')).toBe('14:06 IST');
  });

  it('names a case by its unit, else its district, and asks for a unit first', () => {
    const row = { beat_name: '', range_name: '', division_name: '', queue: 'triage' as const, district: 'North Hills', can_assign: true, next_step: 'acknowledged' };
    expect(casePlace(row)).toBe('North Hills');
    expect(casePlace({ ...row, district: null })).toBe('Needs a unit');
    expect(nextWords(row)).toBe('Choose a unit');
    expect(casePlace({ ...row, queue: 'unit', dispatch_lead: { id: '1', name: 'Hill Range', hierarchyId: '', path: '', boundaryVersionId: null } })).toBe('Hill Range');
    expect(nextWords({ ...row, queue: 'unit' })).toBe('Accept the case');
  });

  it('names the main button by the next step', () => {
    expect(actionWords('acknowledged')).toBe('Accept the case');
    expect(actionWords('reached_site')).toBe('Record arrival');
    expect(actionWords('custom_step', 'Custom step')).toBe('Custom step');
  });

  it('writes a short message with the place, time, position and next step', () => {
    const text = caseMessage({ id: '257', place: 'Beat 08, Range 3', observedAt: '2027-03-18T08:08:00Z',
      latitude: 16.41, longitude: 86.35, next: 'Record arrival' }, 'https://example.test/map?alert=257');
    expect(text.split('\n')).toEqual([
      'Possible fire, not confirmed. Case 257.',
      'Place: Beat 08, Range 3',
      expect.stringMatching(/^Seen by satellite: /),
      'Position: https://www.openstreetmap.org/?mlat=16.41000&mlon=86.35000#map=14/16.41000/86.35000',
      'Next step: Record arrival',
      'https://example.test/map?alert=257'
    ]);
  });

  it('outlines a 375 m pixel as about 375 m of ground', () => {
    const ring = pixelOutline({ longitude: 86.5, latitude: 16.4, scan: 375, track: 375 });
    const [[west, south], [east], , [, north]] = ring;
    expect((east - west) * 111_320 * Math.cos(16.4 * Math.PI / 180)).toBeCloseTo(375, 0);
    expect((north - south) * 110_574).toBeCloseTo(375, 0);
    expect(ring.at(-1)).toEqual(ring[0]);
  });
});
