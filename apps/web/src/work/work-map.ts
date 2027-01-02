import { HttpClient } from '@angular/common/http';
import { AfterViewInit, Component, ElementRef, OnDestroy, ViewEncapsulation, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDropdownMenuImports } from '@spartan-ng/helm/dropdown-menu';
import { RouterLink } from '@angular/router';
import { AuthService } from '../auth';
import { classes } from '../detection-classes';
import { mapRequest } from '../detections';
import { WEB_CONFIG } from '../config';
import type { IncidentRow } from '../incidents';
import { language, translate } from '../language';
import type { WorkspaceMap } from '../map-style';
import type { AlertPage, AlertRow } from '../cases';
import { casePlace } from '../cases';
import { FireDataNote } from '../fire-data-note';
import { ShellNavigation, recordId } from '../shell-navigation';
import { ThemeService } from '../theme';
import { Icon } from '../ui/icon';
import { LiveStatus } from '../ui/live-status';
import { StateRegion } from '../ui/state-region';
import { WallDisplay } from '../wall-display';
import { Workflow } from '../workflow';
import { workspaceFormat } from '../workspace-format';
import { WorkspaceService } from '../workspace';
import { CasePanel, type Pass } from './case-panel';
import { WorkCanvas, type Dot, type Place } from './work-canvas';
import { WorkData } from './work-data';
import { bucketWords, clock, dueWords, monthName, pastPeriods, seasonName, workBuckets, type WindowKey, type WorkBucket } from './work';

const ageOf = (observed: number, now: number) => now - observed < 86_400_000 ? 0 : now - observed < 3 * 86_400_000 ? 1 : 2;

/** The department's home: the public map's panel and map, filled with the department's own work. */
@Component({
  selector: 'fimra-work-map',
  templateUrl: './work-map.html',
  styleUrl: './work-map.css',
  // The map library's class names are global.
  encapsulation: ViewEncapsulation.None,
  providers: [WorkData],
  host: { '(keydown.escape)': 'menu.set(null)' },
  imports: [HlmButtonImports, HlmDropdownMenuImports, RouterLink, CasePanel, FireDataNote, Icon, LiveStatus, StateRegion, Workflow]
})
export class WorkMap implements AfterViewInit, OnDestroy {
  protected readonly msg = translate;
  protected readonly data = inject(WorkData);
  protected readonly navigation = inject(ShellNavigation);
  protected readonly workspace = inject(WorkspaceService);
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  private readonly theme = inject(ThemeService);
  private readonly base = inject(WEB_CONFIG).apiBaseUrl;
  protected readonly wall = inject(WallDisplay);
  private readonly container = viewChild.required<ElementRef<HTMLElement>>('canvas');
  private readonly satellite = viewChild<ElementRef<HTMLElement>>('satellite');
  private canvas?: WorkCanvas;
  private readonly ready = signal(false);
  protected readonly failed = signal('');
  protected readonly now = signal(Date.now());
  private readonly timer = setInterval(() => this.now.set(Date.now()), 30_000);

  protected readonly buckets = workBuckets;
  protected readonly bucketWords = bucketWords;
  protected readonly clock = clock;
  protected readonly alertId = computed(() => recordId(this.navigation.query().get('alert')));
  protected readonly detectionId = computed(() => recordId(this.navigation.query().get('detection')));
  protected readonly incidentId = computed(() => recordId(this.navigation.query().get('incident')));
  protected readonly view = computed(() => this.alertId() ? 'case' : this.incidentId() ? 'incident' : this.detectionId() ? 'hotspot'
    : this.data.bucket() ? 'list' : 'overview');

  protected readonly geography = signal<WorkspaceMap | null>(null);
  protected readonly levels = computed(() => this.geography()?.levels ?? []);
  protected readonly unitName = computed(() => this.data.panel()?.unit?.name ?? this.workspace.current()?.name ?? '');
  /** One step back: from a case to its list or unit, from a unit to the one above. */
  protected readonly backLabel = computed(() => {
    const bucket = this.data.bucket();
    if (this.view() !== 'overview' && this.view() !== 'list' && bucket) return translate(bucketWords[bucket].title);
    if (this.view() !== 'overview') return this.unitName();
    const trail = this.data.panel()?.trail ?? [];
    return trail.at(-1)?.name ?? this.workspace.current()?.name ?? '';
  });
  protected readonly periods = computed(() => pastPeriods(this.data.panel()?.since ?? null, new Date(this.now())));
  protected readonly windows: { key: WindowKey; label: string }[] = [{ key: '24h', label: '24 hours' }, { key: '7d', label: '7 days' }, { key: 'season', label: 'Season' }];
  protected readonly pastLabel = computed(() => {
    const key = this.data.window();
    return key.startsWith('month:') ? monthName(key.slice(6)) : key.startsWith('season:') ? seasonName(Number(key.slice(7))) : translate('Month');
  });
  protected readonly seasonName = seasonName;
  protected readonly monthName = monthName;
  protected readonly unitsTitle = computed(() => {
    const level = this.data.panel()?.units[0]?.level;
    if (!level) return translate('Units');
    return language() === 'en' && !level.endsWith('s') ? level + 's' : translate(level);
  });
  protected readonly askedAt = computed(() => {
    const at = new Date(this.data.asked());
    return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }).format(at) + ' · ' + clock(at);
  });
  protected readonly dueLate = computed(() => this.data.panel()?.buckets.due_now_late ?? 0);

  /** Cases of the chosen work list, with their places, due first. */
  protected readonly listRows = signal<AlertRow[] | null>(null);
  protected readonly dueWords = dueWords;
  protected readonly casePlace = casePlace;
  protected readonly dots = signal<Dot[]>([]);
  protected readonly picked = signal<Dot | null>(null);
  protected readonly incident = signal<IncidentRow | null>(null);
  protected readonly passes = signal<Pass[]>([]);
  protected readonly pass = signal(-1);
  protected readonly menu = signal<'filters' | 'layers' | null>(null);
  protected readonly hidden = signal<ReadonlySet<string>>(new Set());
  protected readonly layerChoices = signal<{ id: string; label: string }[]>([]);
  protected readonly notice = signal('');
  protected readonly classWord = (value: string) => translate(classes[value as keyof typeof classes] ?? value);
  protected readonly join = (parts: (string | null | undefined)[]) => parts.filter(part => !!part).join(' · ');
  protected readonly dateTime = (seconds: number) => workspaceFormat.dateTime(new Date(seconds * 1000));
  private fitted = '';
  private picture?: { set: (background: 'map' | 'latest' | 'detailed') => void };
  private pictures = false;

  constructor() {
    effect(onCleanup => {
      const endpoint = this.data.endpoint();
      if (!endpoint) return;
      const request = this.http.get<WorkspaceMap>(endpoint).subscribe({
        next: info => this.geography.set(info),
        error: () => this.failed.set(translate('Some map data is missing. The lists still work.'))
      });
      onCleanup(() => request.unsubscribe());
    });
    effect(onCleanup => {
      const bucket = this.data.bucket();
      const endpoint = this.data.endpoint();
      this.data.asked();
      this.listRows.set(null);
      if (!bucket || !endpoint) return;
      const params: Record<string, string | number | boolean> = { bucket, sort: 'due', limit: 100 };
      if (this.data.unitPath()) params['unitPath'] = this.data.unitPath();
      if (this.data.large()) params['large'] = true;
      const request = this.http.get<AlertPage>(endpoint + '/alerts', { params }).subscribe({
        next: page => this.listRows.set(page.items),
        error: () => this.listRows.set([])
      });
      onCleanup(() => request.unsubscribe());
    });
    effect(onCleanup => {
      const id = this.incidentId();
      this.incident.set(null);
      if (!id || !this.data.endpoint()) return;
      const request = this.http.get<IncidentRow>(this.data.endpoint() + '/incidents/' + id).subscribe({
        next: incident => {
          this.incident.set(incident);
          if (incident.bounds) this.canvas?.map.fitBounds(incident.bounds, { padding: 80, maxZoom: 12, duration: 0 });
        },
        error: () => this.notice.set(translate('This incident could not be opened.'))
      });
      onCleanup(() => request.unsubscribe());
    });
    effect(() => {
      const info = this.geography();
      this.theme.theme();
      if (!this.ready() || !info || !this.canvas) return;
      untracked(() => {
        this.canvas!.recolour();
        if (this.canvas!.setIndia(this.data.endpoint() + '/tiles/land/', info.pictureState ?? '')) this.loadDistricts();
        this.canvas!.setReference(this.data.endpoint() + '/tiles/reference/{z}/{x}/{y}.mvt?v=' + encodeURIComponent(info.version), info, this.hidden());
        this.layerChoices.set(this.canvas!.choices);
        this.fit();
      });
    });
    effect(() => {
      const url = this.data.tileUrl();
      this.data.asked();
      if (!this.ready()) return;
      this.canvas?.setDots(url);
      this.canvas?.refreshDots();
    });
    effect(() => {
      const panel = this.data.panel();
      const bucket = this.data.bucket();
      const now = this.now();
      if (!this.ready() || !panel) return;
      this.canvas?.setCases(panel.cases.flatMap(item => item.longitude == null || item.latitude == null ? [] : [{
        id: item.id, longitude: item.longitude, latitude: item.latitude, age: ageOf(Date.parse(item.observedAt), now),
        large: item.large, shown: !bucket || item.bucket === bucket
      }]), !!bucket);
      untracked(() => this.fit());
    });
    effect(() => {
      if (this.ready() && this.data.panel()?.outsidePictures && !this.pictures) {
        this.pictures = true;
        void this.bindPictures();
      }
    });
    effect(() => {
      const hidden = this.hidden();
      if (this.ready()) this.canvas?.hide(hidden);
    });
    effect(() => {
      const passes = this.passes();
      const chosen = this.pass();
      if (!this.ready()) return;
      this.canvas?.setPixels(passes.flatMap((item, index) => item.pixels.map(pixel => ({ ...pixel, chosen: chosen < 0 || chosen === index }))));
    });
    effect(() => {
      const dot = this.view() === 'hotspot' ? this.picked() : null;
      if (this.view() === 'overview' || this.view() === 'list') this.canvas?.choose(null);
      if (dot) this.canvas?.choose([dot.longitude, dot.latitude]);
    });
  }

  ngAfterViewInit(): void {
    try {
      this.canvas = new WorkCanvas(this.container().nativeElement, url => mapRequest(url, this.base, document.baseURI, () => {
        const user = this.auth.user();
        if (user?.expired) { this.auth.sessionEnded(); return; }
        return user?.access_token;
      }), {
        ready: () => this.ready.set(true),
        pick: dot => this.pick(dot),
        idle: dots => this.dots.set(dots),
        failed: (source, status) => {
          if (status === 401) this.auth.sessionEnded();
          else if (source === 'detections' || source === 'reference') this.failed.set(translate('Some map data is missing. The lists still work.'));
        }
      });
      this.canvas.map.getCanvas().setAttribute('aria-label', translate('Map. Use arrow keys to pan and plus or minus to zoom. The hotspots are also listed in the panel.'));
    } catch {
      this.failed.set(translate('The map could not start. Lists still work.'));
    }
  }

  /** Outside pictures are optional: a workspace may keep the plain map only. */
  private async bindPictures(): Promise<void> {
    const control = this.satellite()?.nativeElement;
    if (!control || !this.canvas) return;
    const [{ bindSatellite, readBackground }, { addProtocol }] = await Promise.all([
      import('../../../../packages/satellite-pictures/satellite-map'), import('maplibre-gl')]);
    this.picture = bindSatellite(this.canvas.map, control, { below: this.canvas.firstLine, protocol: addProtocol });
    for (const input of Array.from(control.querySelectorAll<HTMLInputElement>('input'))) {
      input.addEventListener('change', () => {
        const background = readBackground(input.value, '');
        this.picture?.set(background);
        this.canvas?.showPicture(background !== 'map');
      });
    }
  }

  private loadDistricts(): void {
    this.http.get<Place[]>(this.data.endpoint() + '/map/districts').subscribe({
      next: places => this.canvas?.setDistricts(places),
      error: () => undefined
    });
  }

  private fit(): void {
    const map = this.canvas?.map;
    const panel = this.data.panel();
    const key = (panel?.unit?.path ?? '') + '|' + (this.geography() ? 'g' : '');
    if (!map || !this.geography() || this.fitted === key || this.view() === 'case' || this.view() === 'incident') return;
    const bounds = panel?.unit?.bounds ?? this.geography()?.jurisdiction ?? this.geography()?.boundary;
    if (!bounds) return;
    this.fitted = key;
    const width = this.container().nativeElement.clientWidth;
    // On a phone the key and the buttons take the lower and right edges.
    map.fitBounds(bounds, { padding: width < 500 ? { top: 12, left: 12, right: 56, bottom: 84 } : Math.min(60, width * 0.08), duration: 0 });
  }

  protected home(): void {
    this.fitted = '';
    this.fit();
  }

  protected zoom(inward: boolean): void {
    if (inward) this.canvas?.map.zoomIn();
    else this.canvas?.map.zoomOut();
  }

  protected nearMe(): void {
    if (!navigator.geolocation) return this.notice.set(translate('Your browser cannot share its place.'));
    this.notice.set(translate('Finding where you are…'));
    navigator.geolocation.getCurrentPosition(position => {
      const at: [number, number] = [position.coords.longitude, position.coords.latitude];
      this.canvas?.here(at);
      this.canvas?.map.flyTo({ center: at, zoom: 10 });
      this.notice.set(translate('The map shows where you are. It is not saved.'));
    }, () => this.notice.set(translate('Your place could not be found. Allow location and try again.')), { timeout: 15_000 });
  }

  protected tv(): void {
    this.wall.toggle();
    if (this.wall.enabled() && document.fullscreenEnabled) void document.documentElement.requestFullscreen().catch(() => undefined);
    else if (document.fullscreenElement) void document.exitFullscreen();
  }

  protected pick(dot: Dot | null): void {
    if (!dot) return;
    this.picked.set(dot);
    if (dot.alertId) this.navigation.update({ alert: dot.alertId, detection: null, incident: null });
    else this.navigation.update({ detection: dot.id, alert: null, incident: null });
  }

  protected openCase(id: string): void {
    this.navigation.update({ alert: id, detection: null, incident: null });
  }

  protected located(row: AlertRow): void {
    if (row.longitude == null || row.latitude == null || !this.canvas) return;
    const at: [number, number] = [row.longitude, row.latitude];
    this.canvas.choose(at);
    // Close enough to see each satellite pixel's outline.
    this.canvas.map.easeTo({ center: at, zoom: Math.max(this.canvas.map.getZoom(), 13), duration: 0 });
  }

  protected setWindow(key: WindowKey): void {
    this.navigation.update({ window: key === '24h' ? null : key });
  }

  protected setLarge(large: boolean): void {
    this.navigation.update({ large: large ? '1' : null });
  }

  protected openBucket(bucket: WorkBucket): void {
    this.navigation.update({ work: bucket, alert: null, detection: null, incident: null });
  }

  protected openUnit(path: string | null): void {
    this.fitted = '';
    this.navigation.update({ unitPath: path, work: null, alert: null, detection: null, incident: null });
  }

  /** The back step: a case returns to its list or unit, a list to the unit, a unit to the one above. */
  protected goBack(): void {
    const view = this.view();
    if (view === 'case' || view === 'incident' || view === 'hotspot') {
      this.passes.set([]);
      this.fitted = '';
      this.navigation.update({ alert: null, detection: null, incident: null });
    } else if (view === 'list') this.navigation.update({ work: null });
    else this.openUnit(this.data.panel()?.trail.at(-1)?.path ?? null);
  }

  protected toggleLayer(id: string): void {
    const hidden = new Set(this.hidden());
    if (hidden.has(id)) hidden.delete(id);
    else hidden.add(id);
    this.hidden.set(hidden);
  }

  protected setFilter(name: 'land' | 'steady', value: string | null): void {
    this.navigation.update({ [name]: value });
  }

  protected step(by: number): void {
    const count = this.passes().length;
    const next = this.pass() < 0 ? (by > 0 ? 0 : count - 1) : this.pass() + by;
    if (next >= 0 && next < count) this.pass.set(next);
  }

  protected caseChanged(): void {
    this.data.refresh();
  }

  ngOnDestroy(): void {
    clearInterval(this.timer);
    if (this.wall.enabled() && document.fullscreenElement) void document.exitFullscreen();
    this.canvas?.remove();
  }
}
