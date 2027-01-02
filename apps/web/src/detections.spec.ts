import { describe, expect, it, vi } from 'vitest';
import { ageColours } from './token-values';
import { ageKey, mapRequest, placesOf, sourceLabel } from './detections';

describe('Hotspot age key', () => {
  it('uses the public site\'s groups for the chosen period', () => {
    expect(ageKey(6).map(group => group.label)).toEqual(['Last 24 hours']);
    expect(ageKey(72).map(group => group.label)).toEqual(['Last 24 hours', '1 to 3 days']);
    expect(ageKey(168).map(group => group.label)).toEqual(['Last 24 hours', '1 to 3 days', '3 to 7 days']);
    expect(ageKey(720).map(group => [group.band, group.label])).toEqual([[0, 'Last 24 hours'], [2, '1 to 3 days'], [3, '3 days or more']]);
    for (const theme of ['light', 'dark'] as const) expect(ageColours[theme][0]).toBe(ageColours[theme][1]);
  });
});

describe('Tile requests', () => {
  const base = 'https://api.example.test/core/';
  const page = 'https://web.example.test';
  const url = base + 'api/v1/workspaces/demo/tiles/detections/{z}/{x}/{y}.mvt';
  it('reads the current token for API tiles only', () => {
    const token = vi.fn(() => 'first');
    for (const asset of ['/map/maplibre-gl-worker.mjs', base + '../other', 'https://api.example.test.evil.test/core/']) {
      expect(mapRequest(asset, base, page, token)).toEqual({ url: asset });
    }
    expect(token).not.toHaveBeenCalled();
    expect(mapRequest(url, base, page, token).headers).toEqual({ Authorization: 'Bearer first' });
    token.mockReturnValue('renewed');
    expect(mapRequest(url, base, page, token).headers).toEqual({ Authorization: 'Bearer renewed' });
    expect(mapRequest(url, base, page, () => undefined).headers).toBeUndefined();
  });
});

describe('Places and sources', () => {
  const levels = [
    { hierarchy: 'territorial', depth: 0, slug: 'state', labels: { en: 'State' } },
    { hierarchy: 'territorial', depth: 1, slug: 'division', labels: { en: 'District' } },
    { hierarchy: 'territorial', depth: 2, slug: 'beat', labels: { en: 'Sub-district' } },
    { hierarchy: 'other', depth: 1, slug: 'zone', labels: { en: 'Zone' } }
  ];

  it('labels places with the workspace levels, smallest first and without the workspace itself', () => {
    const places = { state: { code: 'S', name: 'Demo' }, division: { code: 'D1', name: 'Hill' }, beat: { code: 'B5', name: 'Beat 05' } };
    expect(placesOf({ place_hierarchy: 'territorial', places }, levels)).toEqual([
      { label: 'Sub-district', name: 'Beat 05', code: 'B5' },
      { label: 'District', name: 'Hill', code: 'D1' }
    ]);
    expect(placesOf({ place_hierarchy: 'territorial', places: JSON.stringify(places) }, levels)[1].name).toBe('Hill');
  });

  it('keeps a level with no matched unit and falls back when the levels are not loaded', () => {
    expect(placesOf({ place_hierarchy: 'territorial', places: { division: { name: 'Hill' } } }, levels)[0])
      .toEqual({ label: 'Sub-district', name: '', code: '' });
    expect(placesOf({ place_hierarchy: 'territorial', places: '{"beat":{"name":"B"},"range":{"name":"R"}}' }, []).map(p => p.label))
      .toEqual(['Beat', 'Range']);
    expect(placesOf({ places: 'not json' }, levels)).toEqual([]);
  });

  it('names detection sources', () => {
    expect(['firms', 'upload', '', undefined].map(sourceLabel)).toEqual(['NASA FIRMS', 'upload', 'Unknown', 'Unknown']);
  });
});
