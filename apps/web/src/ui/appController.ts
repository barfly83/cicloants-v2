import teoriaMd from '../../../../docs/teoria.md?raw';
import { encodePlusCode, formatDistance, formatDuration, haversineM } from '../core/geo';
import { parseGpxTrackPoints, routeToGpx, trackToGpx } from '../core/gpx';
import { rankRoutes } from '../core/pheromones';
import { PHEROMONE_COARSE_RES, PHEROMONE_H3_RES, trackToDirectedCells } from '../core/privacy';
import { isDark, nextLightChange } from '../core/sun';
import { checkForUpdate, installedBuild, openApkDownload, RELEASE_PAGE, type UpdateInfo } from '../services/updates';
import { buildBackup, parseBackup, qrSvg, ridesToMerge, saveTextFile, scanQr } from '../services/transfer';
import { cleanTrack, trackStats } from '../core/track';
import type {
  ActiveRide,
  AnonIdentity,
  AppSettings,
  CommunityPoi,
  LatLng,
  PheromoneCell,
  PlannedRoute,
  PoiCategory,
  PoiDraft,
  RideQuality,
  RideRecord,
  RouteStep,
  TrackPoint,
} from '../core/types';
import { POI_META } from '../core/types';
import { BikeMapView, FINE_PHEROMONE_MIN_ZOOM, type MapTheme, type MapViewport } from '../nav/mapView';
import { RideNavigator } from '../nav/navigator';
import { isIOS, isNativeApp, isStandalone } from '../services/geoSource';
import {
  exportRecoveryCode,
  generateIdentity,
  importRecoveryCode,
  recoveryCodeAlias,
  recoveryCodeMatches,
  loadOrCreateIdentity,
} from '../services/identity';
import { FALLBACK_STATIONS, RadioEngine } from '../services/radio';
import { ServiceTimeoutError, planBikeRoutes, planColonyRoute, searchPlace } from '../services/routing';
import { contraflowMeters } from '../core/contraflow';
import { fetchOnewaysAlong } from '../services/oneway';
import { colonyPlan, type ColonyLeg } from '../core/corridor';
import {
  PHEROMONE_UPLOAD_CHUNK,
  ServerRefusal,
  createSyncAdapter,
  type BBox,
  type Leaderboard,
  type LeaderboardPeriod,
  type OverviewResolution,
  type PheromoneOverview,
  type PheromoneResolution,
  type SyncAdapter,
} from '../services/syncAdapter';
import { localStore } from '../storage/db';
import { renderMarkdown } from './markdown';

type Tab = 'plan' | 'ride' | 'rides' | 'colony' | 'profile' | 'info';
type SheetSize = 'peek' | 'half' | 'full';
/** Tappe intermedie massime (BRouter e la scia lavorano tratto per tratto). */
const MAX_VIAS = 5;

const ARROW_BY_MANEUVER: Record<RouteStep['maneuverType'], string> = {
  depart: '↑',
  straight: '↑',
  left: '↰',
  right: '↱',
  slight_left: '↖',
  slight_right: '↗',
  uturn: '↺',
  arrive: '🏁',
};

const QUALITY_LABELS: Record<RideQuality, string> = {
  0.5: '👎 Sconsigliato',
  1: '👍 Normale',
  1.5: '⭐ Ottimo',
};

const STATUS_LABELS: Record<RideRecord['status'], string> = {
  review: 'Da decidere',
  pending: 'In attesa di invio',
  deposited: 'Feromoni depositati',
  private: 'Privata',
  too_short: 'Troppo corta',
};

/** Ogni quanto salvare la registrazione in corso (oltre che a pausa e passaggio in background). */
const ACTIVE_RIDE_SAVE_MS = 20_000;

export class AppController {
  private mapView!: BikeMapView;
  private navigator = new RideNavigator();
  private radio = new RadioEngine();
  private sync!: SyncAdapter;
  private identity!: AnonIdentity;
  private settings!: AppSettings;

  private activeTab: Tab = 'plan';
  private inRideMode = false;
  private startPoint: LatLng | null = null;
  private endPoint: LatLng | null = null;
  private startLabel = '';
  private endLabel = '';
  private routes: PlannedRoute[] = [];
  private routeCells: PheromoneCell[] = [];
  private selectedRoute: PlannedRoute | null = null;
  private communityPois: CommunityPoi[] = [];
  private drafts: PoiDraft[] = [];
  private rides: RideRecord[] = [];
  private leaderboardPeriod: LeaderboardPeriod = 'all';

  // Registrazione in corso
  private rideStartedAt = 0;
  private recordedM = 0;
  private movingSec = 0;
  private lastTelemetryMs = 0;
  private recordedCount = 0;
  private lastActiveSaveMs = 0;
  private lastPausedState = false;
  private stopArmedUntil = 0;

  // Feromoni per zona
  private lastPheroFetch: { bbox: BBox; res: PheromoneResolution; at: number } | null = null;
  private overview: { at: number; cells: PheromoneOverview } | null = null;
  private pheroTimer: number | null = null;
  private uploading = false;

  private sosHoldTimer: number | null = null;
  private sirenCtx: AudioContext | null = null;
  private sirenOsc: OscillatorNode | null = null;
  private toastTimer: number | null = null;
  /** Prossimo tocco sulla mappa in Pianifica: A, B o una tappa intermedia (indice). */
  private pickingEndpoint: 'start' | 'end' | number = 'start';
  /** Tappe intermedie tra A e B, nell'ordine. */
  private vias: Array<{ point: LatLng | null; label: string }> = [];
  /** Pianifica si apre ridotto (A, B, Calcola) e si allarga al primo tocco su un campo. */
  private planExpanded = false;
  /** Tappe non ancora raggiunte durante la navigazione (per i ricalcoli fuori percorso). */
  private rideVias: LatLng[] = [];
  private repositioningDraftId: string | null = null;
  private boundsTimer: number | null = null;
  private sheetSize: SheetSize = 'half';
  private webUpdateReady = false;
  private onboardingStep = 0;

  async init(): Promise<void> {
    this.settings = await localStore.getSettings();
    // Fino alla build 17 il pulsante giorno/notte fissava la mappa per sempre (e ogni dispositivo
    // restava bloccato sulla sua scelta): una volta sola si torna all'automatico.
    if ((this.settings.themeVersion ?? 0) < 2) {
      this.settings.mapTheme = 'auto';
      delete this.settings.themeOverride;
      this.settings.themeVersion = 2;
      await localStore.saveSettings(this.settings);
    }
    // La guida vocale era accesa di default: ora è spenta e si accende dal pulsante in Pedala
    if ((this.settings.voiceVersion ?? 0) < 1) {
      this.settings.voiceEnabled = false;
      this.settings.voiceVersion = 1;
      await localStore.saveSettings(this.settings);
    }
    // Chi ha già visto il benvenuto lungo (con profilo, mappa e SOS) non rivede quelle spiegazioni
    if (this.settings.onboardingDone && !this.settings.tipsSeen) {
      this.settings.tipsSeen = ['profile', 'map', 'sos'];
      await localStore.saveSettings(this.settings);
    }
    this.identity = await loadOrCreateIdentity();
    this.sync = createSyncAdapter(this.settings.apiBaseUrl, async () => this.identity);
    // Memoria dei feromoni sul telefono: via le celle non viste da 30 giorni (l'originale è sul server).
    // Senza server quella memoria è l'unica copia, e non si tocca.
    if (this.sync.mode === 'remote') {
      window.setTimeout(() => void localStore.prunePheromoneCells().catch(() => {}), 15_000);
    }
    this.drafts = await localStore.getAllPoiDrafts();
    this.rides = await localStore.getAllRides();

    this.radio.setVolume(this.settings.radioVolume);
    this.navigator.setVoiceEnabled(this.settings.voiceEnabled);

    const mapEl = document.getElementById('map')!;
    this.mapView = new BikeMapView(mapEl, this.resolveTheme());
    document.documentElement.classList.toggle('map-night', this.mapView.getTheme() === 'night');
    // Tema automatico: si ricontrolla ogni 5 minuti (alba/tramonto)
    window.setInterval(() => {
      if (document.visibilityState === 'visible') this.applyTheme();
    }, 5 * 60_000);
    this.mapView.setDraftPois(this.drafts);

    this.bindEvents();
    this.updateSyncBadge();
    this.updateRidesBadge();
    this.renderRadioStations(FALLBACK_STATIONS);
    // All'avvio si vede solo la mappa: il pannello di Pianifica si apre toccando "Pianifica" in basso

    void this.centerOnUserIfAllowed();
    if (!this.settings.onboardingDone) {
      this.showOnboarding();
    }
    await this.checkInterruptedRide();
    void this.maybeNotifyUpdate();
    window.addEventListener('cicloants:web-update', () => {
      this.webUpdateReady = true;
      this.maybeShowWebUpdate();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.maybeShowWebUpdate();
    });
    if (isNativeApp()) {
      // "Apri l'app" vale anche quando torna in primo piano
      void import('@capacitor/app').then(({ App }) => App.addListener('resume', () => void this.maybeNotifyUpdate()));
    }
    void this.processPendingUploads();
    window.addEventListener('online', () => void this.processPendingUploads());
    // I crediti della mappa stanno sopra il pannello di Pedala, qualunque sia la sua altezza
    const rideControls = document.getElementById('ride-controls');
    if (rideControls && 'ResizeObserver' in window) {
      new ResizeObserver(() => {
        const top = rideControls.getBoundingClientRect().top;
        if (top > 0) document.documentElement.style.setProperty('--ride-panel-h', `${Math.round(window.innerHeight - top + 8)}px`);
      }).observe(rideControls);
    }
  }

  // ───────────────────────────── Eventi ─────────────────────────────

  private bindEvents(): void {
    document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.tab as Tab;
        if (tab === 'ride') {
          // "Pedala" = uscita libera; per seguire un percorso si usa "Naviga" nella scheda del percorso
          this.selectedRoute = null;
          this.mapView.setRoute(null);
          void this.enterRideMode();
        } else {
          this.openSheet(tab);
        }
      });
    });

    document.getElementById('btn-close-sheet')!.addEventListener('click', (e) => {
      e.stopPropagation();
      document.getElementById('sheet')!.classList.add('hidden');
    });
    this.bindSheetDrag();

    document.getElementById('btn-onb-next')!.addEventListener('click', () => void this.nextOnboardingStep());
    document.getElementById('btn-onb-skip')!.addEventListener('click', () => void this.finishOnboarding(false));
    document.getElementById('btn-info')!.addEventListener('click', () => this.openSheet('info'));
    document.getElementById('btn-theme')!.addEventListener('click', () => void this.toggleTheme());
    document.getElementById('sync-dot')!.addEventListener('click', () => {
      this.toast(document.getElementById('sync-dot')!.title, 4000);
      void this.checkConnection();
    });
    window.addEventListener('online', () => void this.checkConnection());
    window.addEventListener('offline', () => this.setConnState('down'));
    window.setInterval(() => {
      if (document.visibilityState === 'visible') void this.checkConnection();
    }, 2 * 60_000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      void this.checkConnection();
      this.applyTheme();
      // A schermo spento la traccia non veniva ridisegnata: la si aggiorna subito
      if (this.inRideMode) {
        this.lastTrackDrawMs = Date.now();
        this.mapView.setRecordedTrack(this.navigator.getTrack());
      }
    });
    this.updateThemeButton();
    document.getElementById('btn-locate')!.addEventListener('click', () => this.locateOnce());
    document.getElementById('btn-pause-ride')!.addEventListener('click', () => this.togglePause());
    document.getElementById('btn-voice')!.addEventListener('click', () => void this.toggleVoice());
    document.getElementById('btn-stop-ride')!.addEventListener('click', () => this.handleStopTap());

    this.mapView.onMapClick = (pos) => {
      if (this.inRideMode) return;
      if (this.repositioningDraftId) {
        const draft = this.drafts.find((d) => d.id === this.repositioningDraftId);
        this.repositioningDraftId = null;
        if (draft) {
          draft.lat = pos.lat;
          draft.lng = pos.lng;
          draft.updatedAt = Date.now();
          void localStore.savePoiDraft(draft).then(() => {
            this.mapView.setDraftPois(this.drafts);
            this.toast('Posizione della bozza aggiornata!');
            this.openSheet('rides');
          });
        }
        return;
      }
      // A pannello chiuso (come all'avvio) toccare la mappa imposta il punto e apre Pianifica
      const sheetClosed = document.getElementById('sheet')!.classList.contains('hidden');
      if (this.activeTab === 'plan' || sheetClosed) {
        const picking = this.pickingEndpoint;
        if (typeof picking === 'number' && this.vias[picking]) {
          this.vias[picking].point = pos;
          this.vias[picking].label = `${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)}`;
          this.pickingEndpoint = this.endPoint ? 'start' : 'end';
          this.toast(`Tappa ${picking + 1} impostata.`);
        } else if (this.pickingEndpoint !== 'end') {
          this.startPoint = pos;
          this.startLabel = `${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)}`;
          this.pickingEndpoint = 'end';
          this.toast('Punto A impostato. Tocca la mappa per la destinazione B.');
        } else {
          this.endPoint = pos;
          this.endLabel = `${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)}`;
          this.pickingEndpoint = 'start';
          this.toast('Destinazione B impostata. Premi "Calcola percorso".');
        }
        this.updatePlanMarkers();
        if (sheetClosed || this.activeTab !== 'plan') this.openSheet('plan');
        else this.renderSheetContent();
      }
    };

    this.mapView.onUpvotePoi = (poiId) => {
      void this.handleUpvotePoi(poiId);
    };

    this.mapView.onBoundsChange = (vp) => {
      if (this.pheroTimer) window.clearTimeout(this.pheroTimer);
      this.pheroTimer = window.setTimeout(() => void this.loadPheromonesFor(vp), 450);

      if (this.sync.mode !== 'remote' || this.inRideMode) return;
      if (this.boundsTimer) window.clearTimeout(this.boundsTimer);
      this.boundsTimer = window.setTimeout(() => {
        void this.sync
          .fetchPois(vp)
          .then((pois) => {
            this.communityPois = pois;
            this.mapView.setCommunityPois(pois);
          })
          .catch(() => {});
      }, 700);
    };

    // ── Navigatore / registrazione ──
    this.navigator.onUpdate = (t) => {
      // Tappa raggiunta (entro 60 m): non conta più nei ricalcoli
      if (this.rideVias.length && haversineM(t.position, this.rideVias[0]) < 60) this.rideVias.shift();
      // Media in movimento: conta solo il tempo in cui si pedala (> 3 km/h, non in pausa)
      const nowMs = Date.now();
      if (this.lastTelemetryMs && t.recording === 'on' && t.speedKmh > 3) {
        this.movingSec += Math.min(10, (nowMs - this.lastTelemetryMs) / 1000);
      }
      this.lastTelemetryMs = nowMs;
      // A schermo spento (telefono in tasca) mappa e numeri non li vede nessunə: si risparmia batteria
      if (document.visibilityState === 'hidden') return;

      this.mapView.updateBikePosition(t.position, t.headingDeg, t.speedKmh, this.inRideMode);
      // La traccia intera si ridisegna al massimo ogni 3 s (con uscite lunghe sono migliaia di punti)
      if (nowMs - this.lastTrackDrawMs > 3000) {
        this.lastTrackDrawMs = nowMs;
        this.mapView.setRecordedTrack(t.trackPoints);
      }

      document.getElementById('tel-speed')!.textContent = String(Math.round(t.speedKmh));
      document.getElementById('tel-done')!.textContent = formatKm(this.recordedM);
      document.getElementById('tel-avg')!.textContent =
        this.movingSec > 20 ? String(Math.round((this.recordedM / this.movingSec) * 3.6)) : '—';
      if (this.selectedRoute) {
        document.getElementById('tel-dist')!.textContent = t.distRemainingM ? formatDistance(t.distRemainingM) : '—';
        document.getElementById('tel-dist-label')!.textContent = 'restanti';
      } else {
        document.getElementById('tel-dist')!.textContent = formatDuration((Date.now() - this.rideStartedAt) / 1000);
        document.getElementById('tel-dist-label')!.textContent = 'tempo';
      }
      const state = t.recording === 'paused' ? 'paused' : t.gpsGood ? 'rec' : 'weak';
      document.getElementById('ride-status')!.textContent =
        state === 'paused' ? 'PAUSA' : state === 'rec' ? 'REC' : 'GPS debole';
      document.getElementById('rec-dot')!.className = `rec-dot is-${state}`;
      document.getElementById('nav-banner')!.dataset.state = state;

      document.getElementById('offroute-pill')!.classList.toggle('hidden', !t.offRoute);

      if (t.nextStep) {
        document.getElementById('nav-arrow')!.textContent = ARROW_BY_MANEUVER[t.nextStep.maneuverType] || '↑';
        document.getElementById('nav-turn-dist')!.textContent = formatDistance(t.distToTurnM);
        document.getElementById('nav-instruction')!.textContent = t.nextStep.instruction;
      }
    };

    this.navigator.onTrackChange = (track, paused) => this.onTrackChange(track, paused);
    this.navigator.onSpeak = () => this.radio.duck(3200);
    this.navigator.onError = (msg) => this.toast(msg);
    this.navigator.onOffRouteReroute = (from, destination) => {
      void this.handleAutoReroute(from, destination);
    };

    // ── POI al volo ──
    document.getElementById('btn-quick-poi')!.addEventListener('click', () => {
      document.getElementById('quick-poi-strip')!.classList.toggle('hidden');
    });
    document.querySelectorAll<HTMLButtonElement>('[data-quick-cat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cat = btn.dataset.quickCat as PoiCategory;
        document.getElementById('quick-poi-strip')!.classList.add('hidden');
        void this.dropQuickPoi(cat);
      });
    });

    // ── Radio ──
    document.getElementById('btn-radio')!.addEventListener('click', () => {
      document.getElementById('radio-drawer')!.classList.toggle('hidden');
    });
    document.getElementById('btn-close-radio')!.addEventListener('click', () => {
      document.getElementById('radio-drawer')!.classList.add('hidden');
    });
    document.getElementById('btn-radio-toggle')!.addEventListener('click', () => this.radio.toggle());
    document.getElementById('btn-radio-prev')!.addEventListener('click', () => this.radio.prev());
    document.getElementById('btn-radio-next')!.addEventListener('click', () => this.radio.next());
    document.getElementById('radio-volume')!.addEventListener('input', (e) => {
      const vol = Number((e.target as HTMLInputElement).value);
      this.radio.setVolume(vol);
      this.settings.radioVolume = vol;
      void localStore.saveSettings(this.settings);
    });
    document.getElementById('btn-radio-search')!.addEventListener('click', async () => {
      const q = (document.getElementById('radio-search-input') as HTMLInputElement).value;
      const stations = await this.radio.searchStations(q);
      this.renderRadioStations(stations);
    });
    document.getElementById('btn-radio-pill-stop')!.addEventListener('click', () => {
      this.radio.pause();
      this.toast('Radio fermata');
    });
    this.radio.onStateChange = (state, station, err) => {
      // Fuori da Pedala la radio accesa si vede (e si ferma) dalla barra in alto
      const on = state === 'playing' || state === 'loading';
      document.getElementById('radio-pill')!.classList.toggle('hidden', !on);
      document.getElementById('radio-pill-name')!.textContent = station?.name || 'Radio';
      const nameEl = document.getElementById('radio-station-name')!;
      const statusEl = document.getElementById('radio-status')!;
      const toggleEl = document.getElementById('btn-radio-toggle')!;
      const btnLabel = document.getElementById('radio-btn-label')!;
      nameEl.textContent = station?.name || '—';
      if (state === 'playing') {
        statusEl.textContent = 'In onda';
        toggleEl.textContent = '⏸ Pausa';
        btnLabel.textContent = 'In onda';
      } else if (state === 'loading') {
        statusEl.textContent = 'Connessione...';
        toggleEl.textContent = '⏹ Stop';
        btnLabel.textContent = 'Carica...';
      } else if (state === 'error') {
        statusEl.textContent = err || 'Errore streaming';
        toggleEl.textContent = '▶ Riprova';
        btnLabel.textContent = 'Radio';
      } else {
        statusEl.textContent = 'In pausa';
        toggleEl.textContent = '▶ Ascolta';
        btnLabel.textContent = 'Radio';
      }
    };

    // ── SOS: pressione prolungata (1.5 s) contro i tocchi accidentali sulle buche ──
    const sosBtn = document.getElementById('btn-sos')!;
    const startHold = (e: Event) => {
      e.preventDefault();
      sosBtn.classList.add('holding');
      if (this.sosHoldTimer) window.clearTimeout(this.sosHoldTimer);
      this.sosHoldTimer = window.setTimeout(() => {
        sosBtn.classList.remove('holding');
        this.openSosModal();
      }, 1500);
    };
    const cancelHold = () => {
      sosBtn.classList.remove('holding');
      if (this.sosHoldTimer) {
        window.clearTimeout(this.sosHoldTimer);
        this.sosHoldTimer = null;
        return true; // rilasciato prima del tempo
      }
      return false;
    };
    sosBtn.addEventListener('pointerdown', startHold);
    sosBtn.addEventListener('pointerup', () => {
      if (cancelHold()) this.toast('Tieni premuto SOS per un secondo e mezzo.');
    });
    sosBtn.addEventListener('pointerleave', cancelHold);
    sosBtn.addEventListener('pointercancel', cancelHold);

    document.getElementById('btn-close-sos')!.addEventListener('click', () => this.closeSosModal());
    document.getElementById('btn-sos-siren')!.addEventListener('click', () => this.toggleSiren());
    document.getElementById('btn-sos-flash')!.addEventListener('click', () => {
      document.getElementById('sos-modal')!.classList.toggle('flashing');
    });
  }

  private renderRadioStations(stations: typeof FALLBACK_STATIONS): void {
    const box = document.getElementById('radio-results')!;
    box.innerHTML = '';
    for (const s of stations) {
      const btn = document.createElement('button');
      const fav = s.uuid.startsWith('fav-') ? '★ ' : '';
      btn.innerHTML = `${fav}${escapeHtml(s.name)} <small>${escapeHtml(s.country)}${s.bitrate ? ` · ${s.bitrate} kbps` : ''}</small>`;
      btn.addEventListener('click', () => this.radio.selectAndPlay(s.uuid));
      box.appendChild(btn);
    }
  }

  // ───────────────────────────── Schede ─────────────────────────────

  private openSheet(tab: Tab): void {
    this.activeTab = tab;
    if (tab === 'profile') this.showTipOnce('profile');
    document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    const titles: Record<Tab, string> = {
      plan: 'Pianifica percorso',
      ride: 'Pedala',
      rides: 'Le tue uscite',
      colony: 'Formicaio',
      profile: 'Profilo e impostazioni',
      info: 'Come funziona',
    };
    document.getElementById('sheet-title')!.textContent = titles[tab];
    const sheet = document.getElementById('sheet')!;
    sheet.classList.remove('hidden');
    this.setSheetSize(tab === 'info' ? 'full' : 'half');
    this.renderSheetContent();
  }

  // ── Pannello trascinabile: ridotto (solo titolo) / metà / quasi tutto schermo ──

  private setSheetSize(size: SheetSize): void {
    this.sheetSize = size;
    const sheet = document.getElementById('sheet')!;
    sheet.classList.remove('sheet-peek', 'sheet-half', 'sheet-full');
    sheet.classList.add(`sheet-${size}`);
  }

  private bindSheetDrag(): void {
    const handle = document.getElementById('sheet-handle')!;
    const order: SheetSize[] = ['peek', 'half', 'full'];
    let startY = 0;
    let dragging = false;

    handle.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      dragging = true;
      startY = e.clientY;
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        /* puntatore sintetico */
      }
    });
    handle.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      const dy = e.clientY - startY;
      const idx = order.indexOf(this.sheetSize);
      if (Math.abs(dy) < 10) {
        // tocco: ridotto ⇄ metà (da tutto schermo torna a metà)
        this.setSheetSize(this.sheetSize === 'half' ? 'peek' : 'half');
      } else if (dy > 0) {
        this.setSheetSize(order[Math.max(0, idx - (dy > 220 ? 2 : 1))]);
      } else {
        this.setSheetSize(order[Math.min(order.length - 1, idx + (dy < -220 ? 2 : 1))]);
      }
    });
    handle.addEventListener('pointercancel', () => {
      dragging = false;
    });
  }

  // ── Tema mappa giorno/notte ──

  private resolveTheme(): MapTheme {
    if (this.settings.mapTheme === 'day' || this.settings.mapTheme === 'night') return this.settings.mapTheme;
    const o = this.settings.themeOverride;
    if (o && Date.now() < o.until) return o.theme;
    const where = this.themePlace();
    return isDark(new Date(), where.lat, where.lng) ? 'night' : 'day';
  }

  private themePlace(): LatLng {
    return this.navigator.getLastPosition() ?? (this.mapView ? this.mapView.getCenter() : { lat: 41.894, lng: 12.482 });
  }

  private applyTheme(): void {
    this.mapView.setTheme(this.resolveTheme());
    this.updateThemeButton();
  }

  /** Il pulsante mostra il tema in cui si passerà: ☀️ se ora è scura, 🌙 se è chiara. */
  private updateThemeButton(): void {
    const btn = document.getElementById('btn-theme');
    if (!btn || !this.mapView) return;
    const night = this.mapView.getTheme() === 'night';
    btn.innerHTML = `<svg class="ico"><use href="#i-${night ? 'sun' : 'moon'}"/></svg>`;
    btn.title = night ? 'Passa alla mappa chiara' : 'Passa alla mappa scura';
    btn.setAttribute('aria-label', btn.title);
  }

  /**
   * Pulsante sulla mappa. In automatico la scelta vale fino al prossimo alba/tramonto, poi si
   * torna all'automatico: così telefono e PC mostrano di nuovo la stessa mappa.
   * Se nel Profilo la mappa è fissa (sempre chiara/scura), il pulsante cambia quella scelta.
   */
  private async toggleTheme(): Promise<void> {
    const next: MapTheme = this.mapView.getTheme() === 'night' ? 'day' : 'night';
    if (this.settings.mapTheme === 'auto') {
      const where = this.themePlace();
      const autoTheme: MapTheme = isDark(new Date(), where.lat, where.lng) ? 'night' : 'day';
      if (next === autoTheme) {
        delete this.settings.themeOverride; // si torna semplicemente all'automatico
      } else {
        const until = nextLightChange(new Date(), where.lat, where.lng);
        this.settings.themeOverride = { theme: next, until: until.getTime() };
        const hhmm = until.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
        this.toast(`Mappa ${next === 'night' ? 'scura' : 'chiara'} fino alle ${hhmm} (${autoTheme === 'night' ? 'alba' : 'tramonto'}), poi torna automatica.`, 4500);
      }
    } else {
      this.settings.mapTheme = next;
    }
    await localStore.saveSettings(this.settings);
    this.applyTheme();
    if (this.activeTab === 'profile') this.renderSheetContent();
  }

  // ── Benvenuto (primo avvio) ──

  private showOnboarding(): void {
    this.onboardingStep = 0;
    this.renderOnboardingStep();
    document.getElementById('onboarding')!.classList.remove('hidden');
  }

  private onboardingSteps(): number {
    return document.querySelectorAll('.onboarding-step').length;
  }

  private renderOnboardingStep(): void {
    document.querySelectorAll<HTMLElement>('.onboarding-step').forEach((el) => {
      el.classList.toggle('hidden', Number(el.dataset.step) !== this.onboardingStep);
    });
    document.querySelectorAll<HTMLElement>('.onboarding-dots span').forEach((el, i) => {
      el.classList.toggle('active', i === this.onboardingStep);
    });
    const last = this.onboardingStep === this.onboardingSteps() - 1;
    document.getElementById('btn-onb-next')!.textContent = last ? 'Attiva la posizione' : 'Avanti';
    document.getElementById('btn-onb-skip')!.textContent = last ? 'Più tardi' : 'Salta';
  }

  private async nextOnboardingStep(): Promise<void> {
    if (this.onboardingStep < this.onboardingSteps() - 1) {
      this.onboardingStep++;
      this.renderOnboardingStep();
      return;
    }
    await this.finishOnboarding(true);
  }

  private async finishOnboarding(askLocation: boolean): Promise<void> {
    document.getElementById('onboarding')!.classList.add('hidden');
    this.settings.onboardingDone = true;
    await localStore.saveSettings(this.settings);
    if (askLocation) {
      // Richiesta del permesso con il contesto appena spiegato
      this.getCurrentPosition()
        .then((ll) => {
          this.mapView.updateBikePosition(ll, 0, 0, false);
          this.mapView.centerOn(ll, 15);
          this.applyTheme();
        })
        .catch(() => this.toast('Posizione non concessa: potrai attivarla al primo “Pedala”.'));
    }
  }

  private renderSheetContent(): void {
    const body = document.getElementById('sheet-body')!;
    if (this.activeTab === 'plan') this.renderPlanSheet(body);
    else if (this.activeTab === 'rides') this.renderRidesSheet(body);
    else if (this.activeTab === 'colony') void this.renderColonySheet(body);
    else if (this.activeTab === 'profile') this.renderProfileSheet(body);
    else if (this.activeTab === 'info') this.renderInfoSheet(body);
  }

  // ── Pianifica ──

  private renderPlanSheet(body: HTMLElement): void {
    const viaRows = this.vias
      .map(
        (v, i) => `
      <div class="field via-field">
        <span class="via-head">Tappa ${i + 1}
          <span class="via-order">
            <button id="btn-via-up-${i}" class="btn-mini" ${i === 0 ? 'disabled' : ''} title="Sposta prima" aria-label="Sposta la tappa ${i + 1} prima">↑</button>
            <button id="btn-via-down-${i}" class="btn-mini" ${i === this.vias.length - 1 ? 'disabled' : ''} title="Sposta dopo" aria-label="Sposta la tappa ${i + 1} dopo">↓</button>
          </span>
        </span>
        <div class="search-row">
          <input id="inp-via-${i}" type="search" enterkeyhint="search" placeholder="Cerca indirizzo" value="${escapeAttr(v.label)}" />
          <button id="btn-pick-via-${i}" class="btn-secondary" title="Scegli sulla mappa">🗺️</button>
          <button id="btn-search-via-${i}" class="btn-secondary">Cerca</button>
          <button id="btn-del-via-${i}" class="btn-secondary" title="Togli la tappa" aria-label="Togli la tappa ${i + 1}">✕</button>
        </div>
        <div id="sug-via-${i}" class="suggest-list hidden"></div>
      </div>`
      )
      .join('');
    body.innerHTML = `<div id="plan-wrap" class="plan-wrap">
      <div class="field">
        <span>Partenza (A)</span>
        <div class="search-row">
          <input id="inp-start" type="search" enterkeyhint="search" placeholder="Indirizzo o tocca la mappa" value="${escapeAttr(this.startLabel)}" />
          <button id="btn-search-start" class="btn-secondary">Cerca</button>
        </div>
        <div id="sug-start" class="suggest-list hidden"></div>
        <button id="btn-here-start" class="btn-link here-link">📍 Usa la mia posizione</button>
      </div>
      ${viaRows}
      <div class="field">
        <span>Destinazione (B)</span>
        <div class="search-row">
          <input id="inp-end" type="search" enterkeyhint="search" placeholder="Indirizzo o tocca la mappa" value="${escapeAttr(this.endLabel)}" />
          <button id="btn-search-end" class="btn-secondary">Cerca</button>
        </div>
        <div id="sug-end" class="suggest-list hidden"></div>
      </div>
      <button id="btn-plan-more" class="btn-link plan-more">＋ Tappe, inverti A e B, peso feromoni</button>
      <div class="btn-row plan-tools plan-extra">
        <button id="btn-swap" class="btn-secondary" title="Inverti partenza e destinazione">⇅ Inverti A e B</button>
        <button id="btn-add-via" class="btn-secondary" ${this.vias.length >= MAX_VIAS ? 'disabled' : ''}>＋ Tappa</button>
      </div>
      <label class="field-inline plan-extra">
        <span>Peso feromoni</span>
        <input id="inp-alpha" type="range" min="0" max="1" step="0.05" value="${this.settings.alpha}" />
        <strong id="alpha-val">${Math.round(this.settings.alpha * 100)}%</strong>
      </label>
      <div class="btn-row">
        <button id="btn-calc-route" class="btn-primary">Calcola percorso</button>
      </div>
      <div id="routes-list"></div>
      <p class="hint plan-extra">Tocca la mappa per impostare A → B, oppure premi <strong>Pedala</strong> per registrare un'uscita libera: è così che si costruisce la mappa dei feromoni.</p>
    </div>`;

    // Ridotto all'apertura: la mappa resta visibile; si allarga toccando un campo o "Altre opzioni"
    const wrap = document.getElementById('plan-wrap')!;
    const expand = () => {
      this.planExpanded = true;
      wrap.classList.remove('plan-compact');
    };
    wrap.classList.toggle('plan-compact', !this.planExpanded && this.vias.length === 0 && this.routes.length === 0);
    wrap.addEventListener('focusin', expand);
    document.getElementById('btn-plan-more')!.addEventListener('click', expand);

    const bindGeocode = (key: string, onPick: (r: { lat: number; lng: number; label: string }) => void) => {
      const inp = document.getElementById(`inp-${key}`) as HTMLInputElement;
      const sug = document.getElementById(`sug-${key}`)!;
      const run = async () => {
        try {
          const results = await searchPlace(inp.value, this.navigator.getLastPosition() ?? this.mapView.getCenter());
          sug.innerHTML = '';
          if (results.length === 0) {
            sug.classList.add('hidden');
            this.toast('Nessun luogo trovato');
            return;
          }
          for (const r of results) {
            const btn = document.createElement('button');
            btn.textContent = r.label;
            btn.addEventListener('click', () => {
              onPick(r);
              inp.value = r.label;
              sug.classList.add('hidden');
              this.updatePlanMarkers();
              this.mapView.centerOn({ lat: r.lat, lng: r.lng }, 15);
            });
            sug.appendChild(btn);
          }
          sug.classList.remove('hidden');
        } catch (err) {
          this.toast(
            err instanceof ServiceTimeoutError
              ? 'La ricerca indirizzi non risponde: riprova tra poco o tocca la mappa.'
              : err instanceof Error
                ? err.message
                : 'Errore nella ricerca indirizzi'
          );
        }
      };
      document.getElementById(`btn-search-${key}`)!.addEventListener('click', () => void run());
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void run();
      });
    };
    bindGeocode('start', (r) => {
      this.startPoint = { lat: r.lat, lng: r.lng };
      this.startLabel = r.label;
    });
    bindGeocode('end', (r) => {
      this.endPoint = { lat: r.lat, lng: r.lng };
      this.endLabel = r.label;
    });
    this.vias.forEach((v, i) => {
      bindGeocode(`via-${i}`, (r) => {
        v.point = { lat: r.lat, lng: r.lng };
        v.label = r.label;
      });
      document.getElementById(`btn-pick-via-${i}`)!.addEventListener('click', () => {
        this.pickingEndpoint = i;
        this.toast(`Tocca la mappa per scegliere la tappa ${i + 1}.`);
        this.setSheetSize('peek');
      });
      const move = (to: number) => {
        if (to < 0 || to >= this.vias.length) return;
        [this.vias[i], this.vias[to]] = [this.vias[to], this.vias[i]];
        this.routes = [];
        this.selectedRoute = null;
        this.mapView.setRoute(null);
        this.updatePlanMarkers();
        this.renderSheetContent();
      };
      document.getElementById(`btn-via-up-${i}`)!.addEventListener('click', () => move(i - 1));
      document.getElementById(`btn-via-down-${i}`)!.addEventListener('click', () => move(i + 1));
      document.getElementById(`btn-del-via-${i}`)!.addEventListener('click', () => {
        this.vias.splice(i, 1);
        if (typeof this.pickingEndpoint === 'number') this.pickingEndpoint = this.endPoint ? 'start' : 'end';
        this.updatePlanMarkers();
        this.renderSheetContent();
      });
    });

    // Il campo toccato decide cosa imposta il prossimo tocco sulla mappa (A, B o una tappa)
    document.getElementById('inp-start')!.addEventListener('focus', () => (this.pickingEndpoint = 'start'));
    document.getElementById('inp-end')!.addEventListener('focus', () => (this.pickingEndpoint = 'end'));
    this.vias.forEach((_, i) =>
      document.getElementById(`inp-via-${i}`)!.addEventListener('focus', () => (this.pickingEndpoint = i))
    );

    document.getElementById('btn-swap')!.addEventListener('click', () => {
      [this.startPoint, this.endPoint] = [this.endPoint, this.startPoint];
      [this.startLabel, this.endLabel] = [this.endLabel, this.startLabel];
      this.vias.reverse();
      this.routes = [];
      this.selectedRoute = null;
      this.mapView.setRoute(null);
      this.updatePlanMarkers();
      this.renderSheetContent();
      if (this.startPoint && this.endPoint) void this.calculateRoutes();
    });
    document.getElementById('btn-add-via')!.addEventListener('click', () => {
      if (this.vias.length >= MAX_VIAS) return;
      this.vias.push({ point: null, label: '' });
      this.renderSheetContent();
      (document.getElementById(`inp-via-${this.vias.length - 1}`) as HTMLInputElement | null)?.focus();
    });

    document.getElementById('btn-here-start')!.addEventListener('click', () => {
      this.getCurrentPosition()
        .then((pos) => {
          this.startPoint = pos;
          this.startLabel = 'La mia posizione';
          (document.getElementById('inp-start') as HTMLInputElement).value = this.startLabel;
          this.updatePlanMarkers();
        })
        .catch((err) => this.toast(err instanceof Error ? err.message : 'Posizione non disponibile'));
    });

    document.getElementById('inp-alpha')!.addEventListener('input', (e) => {
      const v = Number((e.target as HTMLInputElement).value);
      this.settings.alpha = v;
      document.getElementById('alpha-val')!.textContent = `${Math.round(v * 100)}%`;
      void localStore.saveSettings(this.settings);
      if (this.routes.length > 0) {
        this.routes = rankRoutes(this.routes, this.routeCells, v);
        this.selectedRoute = this.routes[0];
        this.mapView.setRoute(this.selectedRoute);
        this.renderRoutesList();
      }
    });

    document.getElementById('btn-calc-route')!.addEventListener('click', () => void this.calculateRoutes());
    this.renderRoutesList();
    this.updateCalcButton();
  }

  private renderRoutesList(): void {
    const box = document.getElementById('routes-list');
    if (!box) return;
    box.innerHTML = '';
    for (const r of this.routes) {
      const card = document.createElement('div');
      card.className = `card ${this.selectedRoute?.id === r.id ? 'selected' : ''}`;
      card.innerHTML = `
        <strong>${escapeHtml(r.label)}</strong>
        <div class="route-meta">
          <span>📏 ${formatDistance(r.distanceM)}</span>
          <span>⏱️ ${formatDuration(r.durationSec)}</span>
          <span>⛰️ +${r.elevationGainM} m</span>
          <span>🐜 ${Math.round(r.pheromoneScore * 100)}%</span>
        </div>
        ${
          r.trailM
            ? `<div class="hint">${formatDistance(r.trailM)} sulle tracce della colonia, così come sono state pedalate: possono includere contromano, marciapiedi o passaggi che le mappe non conoscono. Valuta tu la strada.</div>`
            : ''
        }
        ${
          (r.contraflowM ?? 0) >= 30
            ? `<div class="route-warn">⚠️ Circa ${formatDistance(Math.round(r.contraflowM! / 10) * 10)} contromano rispetto ai sensi unici di OpenStreetMap. Valuta tu se farli.</div>`
            : ''
        }
        <div class="btn-row">
          <button class="btn-secondary" data-select="${r.id}">Vedi</button>
          <button class="btn-secondary" data-gpx="${r.id}">GPX</button>
          <button class="btn-primary" data-go="${r.id}">Naviga</button>
        </div>
      `;
      card.querySelector('[data-select]')!.addEventListener('click', () => {
        this.selectedRoute = r;
        this.mapView.setRoute(r);
        this.mapView.fitRoute(r);
        this.renderRoutesList();
      });
      card.querySelector('[data-gpx]')!.addEventListener('click', () => {
        const slug = r.id.replace(/[^a-z0-9-]+/gi, '-').toLowerCase();
        void saveTextFile(`cicloants-${slug}.gpx`, routeToGpx(r), 'application/gpx+xml');
        this.toast('Percorso esportato in GPX.');
      });
      card.querySelector('[data-go]')!.addEventListener('click', () => {
        this.selectedRoute = r;
        this.mapView.setRoute(r);
        void this.enterRideMode();
      });
      box.appendChild(card);
    }
  }

  private updatePlanMarkers(): void {
    this.mapView.setPlanEndpoints(
      this.startPoint,
      this.endPoint,
      this.vias.map((v) => v.point)
    );
  }

  private calculating = false;

  private async calculateRoutes(): Promise<void> {
    if (!this.startPoint || !this.endPoint) {
      this.toast('Imposta prima Partenza (A) e Destinazione (B).');
      return;
    }
    if (this.calculating) return;
    // Il calcolo dura qualche secondo (BRouter + scia della colonia): il pulsante lo dice, così non
    // sembra che il primo tocco non abbia funzionato
    this.calculating = true;
    this.updateCalcButton();
    try {
      const vias = this.vias.map((v) => v.point).filter((p): p is LatLng => p !== null);
      const routes = await this.planWithColony([this.startPoint, ...vias, this.endPoint]);
      this.routes = rankRoutes(routes, this.routeCells, this.settings.alpha);
      this.selectedRoute = this.routes[0];
      this.mapView.setRoute(this.selectedRoute);
      this.mapView.fitRoute(this.selectedRoute);
      this.renderRoutesList();
      void this.checkContraflow();
    } catch (err) {
      this.toast(err instanceof Error ? err.message : 'Errore nel calcolo del percorso');
    } finally {
      this.calculating = false;
      this.updateCalcButton();
    }
  }

  /** Scia della colonia: quanti metri vanno contro un senso unico di OpenStreetMap (lo si dice, non si vieta). */
  private async checkContraflow(): Promise<void> {
    const colony = this.routes.find((r) => r.trailParts?.length);
    if (!colony) return;
    try {
      const ways = await fetchOnewaysAlong(colony.trailParts!);
      colony.contraflowM = contraflowMeters(colony.trailParts!, ways);
      if (new URLSearchParams(location.search).has('debug')) {
        (window as unknown as Record<string, unknown>).__cicloContraflow = { ways: ways.length, meters: colony.contraflowM };
      }
      if (this.routes.includes(colony) && this.activeTab === 'plan') this.renderRoutesList();
    } catch {
      // Servizio non raggiungibile: resta l'avviso generico sulla scia
    }
  }

  private updateCalcButton(): void {
    const btn = document.getElementById('btn-calc-route') as HTMLButtonElement | null;
    if (!btn) return;
    btn.disabled = this.calculating;
    btn.classList.toggle('is-busy', this.calculating);
    btn.textContent = this.calculating ? 'Calcolo in corso…' : 'Calcola percorso';
  }

  /**
   * Alternative BRouter + "Scia della colonia": un percorso in più che passa dalle strade più
   * battute tra A e B, anche se nessuna alternativa di BRouter ci passa. Lascia in
   * `this.routeCells` le celle della zona, per il punteggio α.
   */
  private async planWithColony(points: LatLng[]): Promise<PlannedRoute[]> {
    // Celle in tutta la zona del viaggio (con margine): la scia può correre parallela ai percorsi
    let longest = 0;
    for (let i = 1; i < points.length; i++) longest = Math.max(longest, haversineM(points[i - 1], points[i]));
    const midLat = points.reduce((n, p) => n + p.lat, 0) / points.length;
    const padLat = Math.min(0.05, Math.max(0.006, (longest * 0.35) / 111_000));
    const padLng = padLat / Math.cos((midLat * Math.PI) / 180);
    const corridorPts: LatLng[] = [
      { lat: Math.min(...points.map((p) => p.lat)) - padLat, lng: Math.min(...points.map((p) => p.lng)) - padLng },
      { lat: Math.max(...points.map((p) => p.lat)) + padLat, lng: Math.max(...points.map((p) => p.lng)) + padLng },
    ];
    const [routes, cells] = await Promise.all([planBikeRoutes(points), this.fetchCellsAlong(corridorPts)]);
    this.routeCells = cells;

    // Scia della colonia tratto per tratto (A → tappe → B); dove non c'è scia si va su strada
    const legs: ColonyLeg[] = [];
    let anyTrail = false;
    for (let i = 1; i < points.length; i++) {
      const part = colonyPlan(points[i - 1], points[i], cells);
      if (part.some((l) => l.kind === 'trail')) anyTrail = true;
      legs.push(...(part.length ? part : [{ kind: 'road' as const, from: points[i - 1], to: points[i] }]));
    }
    const colony = anyTrail ? await planColonyRoute(legs) : null;
    if (colony) {
      colony.trailParts = legs.flatMap((l) => (l.kind === 'trail' ? [l.points] : []));
      const shortest = Math.min(...routes.map((r) => r.distanceM));
      // Una scia che allunga troppo non è una scorciatoia della colonia: non la si propone
      if (colony.distanceM <= shortest * 1.6 + 500) routes.push(colony);
    }
    return routes;
  }

  /** Celle feromone di dettaglio nella zona dei percorsi (per il punteggio α). */
  private async fetchCellsAlong(points: LatLng[]): Promise<PheromoneCell[]> {
    if (points.length === 0) return [];
    let s = 90, w = 180, n = -90, e = -180;
    for (const p of points) {
      s = Math.min(s, p.lat);
      n = Math.max(n, p.lat);
      w = Math.min(w, p.lng);
      e = Math.max(e, p.lng);
    }
    const pad = 0.002; // ~200 m
    try {
      return await this.sync.fetchPheromones(
        { south: s - pad, west: w - pad, north: n + pad, east: e + pad },
        PHEROMONE_H3_RES
      );
    } catch {
      return [];
    }
  }

  // ── Feromoni sulla mappa (caricati per zona e livello di zoom) ──

  private async loadPheromonesFor(vp: MapViewport, force = false): Promise<void> {
    if (vp.zoom < 9) {
      // Da lontano: le zone già mappate in esagoni grandi (riassunto di tutta la mappa, aggiornato ogni ora)
      this.lastPheroFetch = null;
      try {
        if (!this.overview || Date.now() - this.overview.at > 10 * 60_000) {
          this.overview = { at: Date.now(), cells: await this.sync.fetchOverview() };
        }
        const res: OverviewResolution = vp.zoom < 5.5 ? 4 : vp.zoom < 7.5 ? 5 : 6;
        if (this.mapView.getViewport().zoom < 9) this.mapView.setPheromones(this.overview.cells[res]);
      } catch (err) {
        console.warn('Vista da lontano non caricata:', err);
      }
      return;
    }
    const res: PheromoneResolution = vp.zoom >= FINE_PHEROMONE_MIN_ZOOM ? PHEROMONE_H3_RES : PHEROMONE_COARSE_RES;
    if (res === PHEROMONE_H3_RES && !this.inRideMode) this.showTipOnce('map');
    const last = this.lastPheroFetch;
    const fresh = last && Date.now() - last.at < 120_000;
    if (!force && fresh && last.res === res && bboxContains(last.bbox, vp)) return;

    // Si scarica un'area più ampia della vista per non riscaricare a ogni piccolo spostamento
    const padLat = (vp.north - vp.south) * 0.4;
    const padLng = (vp.east - vp.west) * 0.4;
    const bbox: BBox = {
      south: vp.south - padLat,
      north: vp.north + padLat,
      west: vp.west - padLng,
      east: vp.east + padLng,
    };
    try {
      const cells = await this.sync.fetchPheromones(bbox, res);
      this.lastPheroFetch = { bbox, res, at: Date.now() };
      this.mapView.setPheromones(cells);
    } catch (err) {
      console.warn('Feromoni non caricati:', err);
    }
  }

  private refreshPheromones(): void {
    void this.loadPheromonesFor(this.mapView.getViewport(), true);
  }

  // ── Uscite (registrazioni + bozze POI) ──

  private renderRidesSheet(body: HTMLElement): void {
    body.innerHTML = '';

    const toReview = this.rides.filter((r) => r.status === 'review');
    const pending = this.rides.filter((r) => r.status === 'pending');
    const draftsOnly = this.drafts.filter((d) => d.status === 'draft');

    if (toReview.length) {
      body.appendChild(sectionTitle('Da decidere'));
      for (const r of toReview) body.appendChild(this.rideReviewCard(r));
    }

    if (pending.length) {
      body.appendChild(sectionTitle('In attesa di invio'));
      const card = document.createElement('div');
      card.className = 'card';
      const cells = pending.reduce((n, r) => n + (r.pendingCells?.length || 0), 0);
      card.innerHTML = `
        <div class="hint">${pending.length} uscit${pending.length === 1 ? 'a' : 'e'} · ${cells} celle da inviare. Riprovo da solo quando torna la rete.</div>
        <div class="btn-row"><button class="btn-primary" id="btn-retry-uploads">Invia ora</button></div>`;
      card.querySelector('#btn-retry-uploads')!.addEventListener('click', () => void this.processPendingUploads(true));
      body.appendChild(card);
    }

    if (draftsOnly.length) {
      body.appendChild(sectionTitle('Punti segnalati da completare'));
      for (const d of draftsOnly) body.appendChild(this.draftCard(d));
    }

    body.appendChild(sectionTitle('Storico'));
    const history = this.rides.filter((r) => r.status !== 'review');
    if (history.length === 0) {
      const p = document.createElement('p');
      p.className = 'hint';
      p.innerHTML =
        'Nessuna uscita ancora. Premi <strong>Pedala</strong> per registrare: la traccia resta sul telefono finché non decidi tu di depositarla come feromone.';
      body.appendChild(p);
    }
    for (const r of history.slice(0, 60)) body.appendChild(this.rideHistoryRow(r));

    // Import GPX in fondo e discreto: serve a chi registra anche con un ciclocomputer
    const imp = document.createElement('div');
    imp.className = 'gpx-import';
    imp.innerHTML = `
      <span class="hint">Hai registrato con un ciclocomputer o un'altra app?</span>
      <button id="btn-gpx-import" class="btn-secondary">Importa GPX</button>
      <input id="inp-gpx-file" type="file" accept=".gpx,application/gpx+xml,text/xml" hidden />`;
    const file = imp.querySelector('#inp-gpx-file') as HTMLInputElement;
    imp.querySelector('#btn-gpx-import')!.addEventListener('click', () => file.click());
    file.addEventListener('change', () => void this.importGpx(file));
    body.appendChild(imp);
  }

  private rideReviewCard(r: RideRecord): HTMLElement {
    const card = document.createElement('div');
    card.className = 'card ride-review';
    const avg = r.movingTimeSec > 0 ? (r.distanceM / r.movingTimeSec) * 3.6 : 0;
    card.innerHTML = `
      <div class="ride-title-row"><strong>${escapeHtml(rideTitle(r))}</strong><button class="title-edit" data-act="rename" title="Rinomina" aria-label="Rinomina l'uscita"><svg class="ico"><use href="#i-edit"/></svg></button></div>
      <div class="route-meta">
        <span>📏 ${formatDistance(r.distanceM)}</span>
        <span>⏱️ ${formatDuration(r.movingTimeSec)}</span>
        <span>🚴 ${avg.toFixed(1)} km/h</span>
      </div>
      <div class="hint">Com'era il percorso? La valutazione pesa il feromone depositato.</div>
      <div class="chip-row">
        ${([0.5, 1, 1.5] as RideQuality[])
          .map((q) => `<button class="chip ${r.quality === q ? 'active' : ''}" data-q="${q}">${QUALITY_LABELS[q]}</button>`)
          .join('')}
      </div>
      <div class="btn-row">
        <button class="btn-primary" data-act="deposit">Deposita feromoni</button>
        <button class="btn-secondary" data-act="private">Tieni privata</button>
      </div>
      <div class="btn-row">
        <button class="btn-secondary" data-act="show">Vedi sulla mappa</button>
        <button class="btn-secondary" data-act="gpx">GPX</button>
        <button class="btn-danger" data-act="delete">Elimina</button>
      </div>`;
    card.querySelectorAll<HTMLButtonElement>('[data-q]').forEach((b) =>
      b.addEventListener('click', async () => {
        r.quality = Number(b.dataset.q) as RideQuality;
        await localStore.saveRide(r);
        this.renderSheetContent();
      })
    );
    card.querySelector('[data-act="deposit"]')!.addEventListener('click', () => void this.depositRide(r));
    card.querySelector('[data-act="private"]')!.addEventListener('click', async () => {
      r.status = 'private';
      await localStore.saveRide(r);
      this.updateRidesBadge();
      this.renderSheetContent();
      this.toast('Uscita tenuta privata: resta solo su questo telefono.');
    });
    this.bindRideCommon(card, r);
    return card;
  }

  private rideHistoryRow(r: RideRecord): HTMLElement {
    const row = document.createElement('div');
    row.className = 'card ride-row';
    const extra =
      r.status === 'deposited' && r.depositedCells
        ? ` · ${r.depositedCells} celle${r.pioneerCells ? `, ${r.pioneerCells} pioniere` : ''}`
        : '';
    row.innerHTML = `
      <div class="ride-row-head">
        <div class="ride-title-row"><strong>${escapeHtml(rideTitle(r))}</strong><button class="title-edit" data-act="rename" title="Rinomina" aria-label="Rinomina l'uscita"><svg class="ico"><use href="#i-edit"/></svg></button></div>
        <span class="status status-${r.status}">${STATUS_LABELS[r.status]}</span>
      </div>
      <div class="hint">${formatDistance(r.distanceM)} · ${formatDuration(r.movingTimeSec)}${extra}</div>
      <div class="btn-row">
        <button class="btn-secondary" data-act="show">Vedi</button>
        <button class="btn-secondary" data-act="gpx">GPX</button>
        ${r.status === 'private' ? '<button class="btn-secondary" data-act="review">Deposita…</button>' : ''}
        <button class="btn-danger" data-act="delete">Elimina</button>
      </div>`;
    row.querySelector('[data-act="review"]')?.addEventListener('click', async () => {
      r.status = 'review';
      await localStore.saveRide(r);
      this.updateRidesBadge();
      this.renderSheetContent();
    });
    this.bindRideCommon(row, r);
    return row;
  }

  private bindRideCommon(el: HTMLElement, r: RideRecord): void {
    el.querySelector('[data-act="rename"]')!.addEventListener('click', async () => {
      const name = prompt('Nome dell’uscita (vuoto = data e ora):', rideTitle(r));
      if (name === null) return;
      const clean = name.trim().slice(0, 60);
      if (clean) r.label = clean;
      else delete r.label;
      await localStore.saveRide(r);
      this.renderSheetContent();
    });
    el.querySelector('[data-act="show"]')!.addEventListener('click', () => {
      this.mapView.setRecordedTrack(r.points);
      this.mapView.fitPoints(r.points);
      document.getElementById('sheet')!.classList.add('hidden');
    });
    el.querySelector('[data-act="gpx"]')!.addEventListener('click', () => {
      const d = new Date(r.startedAt);
      const stamp = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}`;
      void saveTextFile(`cicloants-uscita-${stamp}.gpx`, trackToGpx(rideTitle(r), r.points), 'application/gpx+xml');
      this.toast('Traccia completa esportata (contiene anche partenza e arrivo: condividila con attenzione).');
    });
    el.querySelector('[data-act="delete"]')!.addEventListener('click', async () => {
      const note =
        r.status === 'deposited'
          ? '\nI feromoni già depositati restano sulla mappa comune (sono anonimi e non collegabili a te).'
          : '';
      if (!confirm(`Eliminare questa uscita dal telefono?${note}`)) return;
      await localStore.deleteRide(r.id);
      this.rides = this.rides.filter((x) => x.id !== r.id);
      this.mapView.setRecordedTrack([]);
      this.updateRidesBadge();
      this.renderSheetContent();
    });
  }

  private draftCard(d: PoiDraft): HTMLElement {
    const card = document.createElement('div');
    card.className = 'card';
    const opts = (Object.keys(POI_META) as PoiCategory[])
      .map((k) => `<option value="${k}" ${k === d.category ? 'selected' : ''}>${POI_META[k].icon} ${POI_META[k].label}</option>`)
      .join('');
    card.innerHTML = `
      <div class="hint">${new Date(d.createdAt).toLocaleString('it-IT')} · ${d.lat.toFixed(5)}, ${d.lng.toFixed(5)}</div>
      <select data-cat>${opts}</select>
      <textarea rows="2" placeholder="Descrizione (es. fontanella, rampa comoda, buca pericolosa...)" data-note>${escapeHtml(d.note)}</textarea>
      <div class="btn-row">
        <button class="btn-secondary" data-move>Sposta pin</button>
        <button class="btn-secondary" data-save>Salva bozza</button>
        <button class="btn-primary" data-pub>Pubblica</button>
        <button class="btn-danger" data-del>Elimina</button>
      </div>
    `;
    const catSel = card.querySelector('[data-cat]') as HTMLSelectElement;
    const noteInp = card.querySelector('[data-note]') as HTMLTextAreaElement;

    card.querySelector('[data-move]')!.addEventListener('click', () => {
      this.repositioningDraftId = d.id;
      document.getElementById('sheet')!.classList.add('hidden');
      this.mapView.centerOn({ lat: d.lat, lng: d.lng }, 17.5);
      this.toast('Tocca la mappa nel punto esatto del POI.');
    });

    card.querySelector('[data-save]')!.addEventListener('click', async () => {
      d.category = catSel.value as PoiCategory;
      d.note = noteInp.value.trim();
      d.updatedAt = Date.now();
      await localStore.savePoiDraft(d);
      this.mapView.setDraftPois(this.drafts);
      this.toast('Bozza aggiornata');
    });

    card.querySelector('[data-pub]')!.addEventListener('click', async () => {
      const desc = noteInp.value.trim() || POI_META[catSel.value as PoiCategory].label;
      if (desc.length < 3) {
        this.toast('Aggiungi una breve descrizione (min 3 caratteri).');
        return;
      }
      try {
        const published = await this.sync.publishPoi({
          lat: d.lat,
          lng: d.lng,
          category: catSel.value as PoiCategory,
          description: desc,
        });
        d.category = catSel.value as PoiCategory;
        d.note = desc;
        d.status = 'published';
        d.remoteId = published.id;
        d.updatedAt = Date.now();
        await localStore.savePoiDraft(d);
        this.communityPois.push(published);
        this.mapView.setCommunityPois(this.communityPois);
        this.mapView.setDraftPois(this.drafts);
        this.updateRidesBadge();
        this.renderSheetContent();
        this.toast(
          this.sync.mode === 'remote'
            ? 'POI pubblicato sulla mappa condivisa!'
            : 'Salvato localmente (configura l’API nel Profilo per condividerlo).'
        );
      } catch (err) {
        this.toast(err instanceof Error ? err.message : 'Errore pubblicazione POI');
      }
    });

    card.querySelector('[data-del]')!.addEventListener('click', async () => {
      await localStore.deletePoiDraft(d.id);
      this.drafts = this.drafts.filter((x) => x.id !== d.id);
      this.mapView.setDraftPois(this.drafts);
      this.updateRidesBadge();
      this.renderSheetContent();
    });
    return card;
  }

  private async importGpx(input: HTMLInputElement): Promise<void> {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const points = parseGpxTrackPoints(await file.text());
      if (points.length < 3) {
        this.toast('File GPX non valido o con troppi pochi punti.');
        return;
      }
      const stats = trackStats(points);
      const ride: RideRecord = {
        id: crypto.randomUUID(),
        startedAt: points[0].ts,
        endedAt: points[points.length - 1].ts,
        points,
        distanceM: stats.distanceM,
        movingTimeSec: stats.movingTimeSec,
        status: 'review',
        quality: 1,
        source: 'gpx',
        label: file.name.replace(/\.gpx$/i, ''),
      };
      await localStore.saveRide(ride);
      this.rides.unshift(ride);
      this.updateRidesBadge();
      this.renderSheetContent();
      this.mapView.setRecordedTrack(points);
      this.toast('Traccia importata: decidi se depositarla come feromone.');
    } catch (err) {
      this.toast(err instanceof Error ? err.message : 'Errore lettura GPX');
    } finally {
      input.value = '';
    }
  }

  // ── Deposito feromoni: coda resiliente a blocchi ──

  private async depositRide(r: RideRecord): Promise<void> {
    const { cells, dirs } = trackToDirectedCells(cleanTrack(r.points), this.settings.endpointTrimMeters);
    if (cells.length === 0) {
      r.status = 'too_short';
      await localStore.saveRide(r);
      this.updateRidesBadge();
      this.renderSheetContent();
      this.toast(`Uscita troppo corta dopo il taglio privacy (${this.settings.endpointTrimMeters} m a inizio e fine).`);
      return;
    }
    r.status = 'pending';
    r.pendingCells = cells;
    r.pendingDirs = dirs;
    r.directionsSent = true;
    r.depositedCells = 0;
    r.pioneerCells = 0;
    await localStore.saveRide(r);
    this.updateRidesBadge();
    this.renderSheetContent();
    await this.processPendingUploads(true);
  }

  private lastRefusalCode: string | null = null;
  private lastTrackDrawMs = 0;
  private savedOnHide = false;

  private async processPendingUploads(verbose = false): Promise<void> {
    if (this.uploading) return;
    const queue = this.rides.filter((r) => r.status === 'pending' && r.pendingCells?.length);
    if (queue.length === 0) {
      // Niente da inviare: è il momento di mandare il verso delle uscite vecchie
      void this.backfillDirections();
      return;
    }
    this.uploading = true;
    let totalCells = 0;
    let totalPioneer = 0;
    let rejected = 0;
    try {
      for (const r of queue) {
        while (r.pendingCells && r.pendingCells.length > 0) {
          const chunk = r.pendingCells.slice(0, PHEROMONE_UPLOAD_CHUNK);
          const dirChunk =
            r.pendingDirs && r.pendingDirs.length === r.pendingCells.length
              ? r.pendingDirs.slice(0, PHEROMONE_UPLOAD_CHUNK)
              : undefined;
          let res: { accepted: number; pioneer: number };
          try {
            res = await this.sync.submitPheromoneCells(
              chunk,
              r.quality,
              r.depositedCells ? 1 : 0,
              { rideId: r.id, movingSec: Math.round(r.movingTimeSec), distanceM: Math.round(r.distanceM) },
              dirChunk
            );
          } catch (err) {
            // Blocco rifiutato perché non sembra un percorso: non lo si riprova all'infinito
            if (err instanceof ServerRefusal && err.code === 'implausible') {
              res = { accepted: 0, pioneer: 0 };
              rejected += chunk.length;
            } else throw err;
          }
          r.pendingCells = r.pendingCells.slice(chunk.length);
          if (r.pendingDirs) r.pendingDirs = r.pendingDirs.slice(chunk.length);
          r.depositedCells = (r.depositedCells || 0) + res.accepted;
          r.pioneerCells = (r.pioneerCells || 0) + res.pioneer;
          totalCells += res.accepted;
          totalPioneer += res.pioneer;
          if (r.pendingCells.length === 0) {
            r.status = 'deposited';
            delete r.pendingCells;
            delete r.pendingDirs;
          }
          await localStore.saveRide(r);
        }
      }
      if (totalCells > 0) {
        this.toast(
          `🐜 Depositate ${totalCells} celle di feromone${totalPioneer ? ` (${totalPioneer} pioniere: nessunə era mai passatə di lì!)` : ''}.`,
          5000
        );
      }
      if (rejected > 0) {
        this.toast(`${rejected} celle non inviate: non formavano un percorso continuo.`, 5000);
      }
    } catch (err) {
      if (err instanceof ServerRefusal && err.code) {
        // Limiti giornalieri o profilo sospeso: lo si dice sempre, una volta per sessione
        if (verbose || this.lastRefusalCode !== err.code) this.toast(err.message, 7000);
        this.lastRefusalCode = err.code;
      } else if (verbose) {
        this.toast(`Invio rimandato: riprovo quando torna la rete (${err instanceof Error ? err.message : 'errore'}).`, 5000);
      }
    } finally {
      this.uploading = false;
      this.updateRidesBadge();
      if (this.activeTab === 'rides') this.renderSheetContent();
      if (totalCells > 0) this.refreshPheromones();
    }
    void this.backfillDirections();
  }

  private backfilling = false;

  /**
   * Le uscite inviate prima che esistesse il verso di percorrenza: si manda il verso dalle tracce
   * rimaste sul telefono (il server aggiorna solo il verso, non il peso). Una volta per uscita.
   */
  private async backfillDirections(): Promise<void> {
    if (this.backfilling || this.uploading || this.sync.mode !== 'remote' || !navigator.onLine) return;
    const todo = this.rides.filter((r) => r.status === 'deposited' && !r.directionsSent && r.points.length > 1);
    if (todo.length === 0) return;
    this.backfilling = true;
    let updated = 0;
    try {
      for (const r of todo) {
        const { cells, dirs } = trackToDirectedCells(cleanTrack(r.points), this.settings.endpointTrimMeters);
        for (let i = 0; i < cells.length; i += PHEROMONE_UPLOAD_CHUNK) {
          try {
            updated += await this.sync.submitDirections(
              cells.slice(i, i + PHEROMONE_UPLOAD_CHUNK),
              dirs.slice(i, i + PHEROMONE_UPLOAD_CHUNK),
              r.quality
            );
          } catch (err) {
            if (err instanceof ServerRefusal && err.code === 'implausible') continue;
            throw err; // limite giornaliero o rete: si riprova un'altra volta
          }
        }
        r.directionsSent = true;
        await localStore.saveRide(r);
      }
    } catch {
      // si riprova al prossimo avvio
    } finally {
      this.backfilling = false;
      if (updated > 0) this.refreshPheromones();
    }
  }

  // ── Formicaio: statistiche personali + classifica (separato dalle funzioni di guida) ──

  private async renderColonySheet(body: HTMLElement): Promise<void> {
    const mine = this.rides.filter((r) => r.status !== 'review');
    const deposited = this.rides.filter((r) => r.status === 'deposited');
    const totKm = mine.reduce((n, r) => n + r.distanceM, 0) / 1000;
    const totSec = mine.reduce((n, r) => n + r.movingTimeSec, 0);
    const pioneer = deposited.reduce((n, r) => n + (r.pioneerCells || 0), 0);

    const srv = this.myServerStats;
    body.innerHTML = `
      <div class="card">
        <div class="ride-row-head">
          <strong>Classifica CicloAnts</strong>
          <div class="chip-row">
            <button class="chip ${this.leaderboardPeriod === 'all' ? 'active' : ''}" data-period="all">Sempre</button>
            <button class="chip ${this.leaderboardPeriod === 'month' ? 'active' : ''}" data-period="month">Mese</button>
            <button class="chip ${this.leaderboardPeriod === 'day' ? 'active' : ''}" data-period="day">Oggi</button>
          </div>
        </div>
        <div id="colony-count" class="colony-count hidden"></div>
        <div id="leaderboard-box" class="hint">Caricamento…</div>
      </div>
      <div class="card">
        <strong>Le statistiche di ${escapeHtml(this.identity.alias)}</strong>
        <div id="my-stats">${this.renderMyStats(srv)}</div>
        <div class="hint">Su questo dispositivo: ${mine.length} uscite, ${totKm.toFixed(1)} km, ${formatDuration(totSec)} in sella, ${pioneer} celle pioniere.</div>
      </div>
      <div class="card">
        <strong>Traguardi</strong>
        <div class="badge-grid" id="achv-grid">${renderAchievements(this.rides, srv)}</div>
      </div>
      <p class="hint">In classifica sei <strong>${escapeHtml(this.identity.alias)}</strong>. Nome e dispositivi collegati si gestiscono dal <a href="#" id="lnk-profile">Profilo</a>.</p>
    `;

    body.querySelectorAll<HTMLButtonElement>('[data-period]').forEach((b) =>
      b.addEventListener('click', () => {
        this.leaderboardPeriod = b.dataset.period as LeaderboardPeriod;
        this.renderSheetContent();
      })
    );
    body.querySelector('#lnk-profile')!.addEventListener('click', (e) => {
      e.preventDefault();
      this.openSheet('profile');
    });

    const box = body.querySelector('#leaderboard-box') as HTMLElement;
    if (this.sync.mode !== 'remote') {
      box.textContent = 'La classifica è disponibile quando il backend condiviso è collegato (Profilo).';
      return;
    }
    try {
      const [lb, all] = await Promise.all([
        this.sync.fetchLeaderboard(this.leaderboardPeriod),
        this.leaderboardPeriod === 'all' ? Promise.resolve(null) : this.sync.fetchLeaderboard('all'),
      ]);
      if (this.activeTab !== 'colony') return;
      box.classList.remove('hint');
      box.innerHTML = renderLeaderboard(lb);
      const c = (all ?? lb).colony ?? lb.colony;
      const countEl = body.querySelector('#colony-count') as HTMLElement | null;
      if (c && countEl) {
        countEl.innerHTML = `🐜 La colonia conta <strong>${c.ants}</strong> ${c.ants === 1 ? 'formica' : 'formiche'}: <strong>${c.depositors}</strong> hanno già lasciato feromoni, <strong>${c.activeMonth}</strong> questo mese, <strong>${c.activeToday}</strong> oggi.`;
        countEl.classList.remove('hidden');
      }
      const me = (all ?? lb).me;
      if (me) {
        this.myServerStats = me;
        body.querySelector('#my-stats')!.innerHTML = this.renderMyStats(me);
        body.querySelector('#achv-grid')!.innerHTML = renderAchievements(this.rides, me);
      } else {
        body.querySelector('#my-stats')!.innerHTML =
          '<div class="hint">Nessuna uscita depositata ancora: i totali compaiono qui, uguali su tutti i tuoi dispositivi.</div>';
      }
    } catch (err) {
      box.textContent = err instanceof Error ? err.message : 'Classifica non disponibile';
    }
  }

  /** Totali del profilo sul server: valgono su tutti i dispositivi collegati (QR). */
  private myServerStats: ServerStats | null = null;

  private renderMyStats(s: ServerStats | null): string {
    if (!s) {
      return `<div class="hint">${this.sync.mode === 'remote' ? 'Caricamento dei totali dalla colonia…' : 'Totali disponibili quando il server è collegato.'}</div>`;
    }
    return `
      <div class="stat-grid">
        <div><b>${s.km.toFixed(1)}</b><small>km depositati</small></div>
        <div><b>${s.rides}</b><small>uscite depositate</small></div>
        <div><b>${s.cells}</b><small>celle segnate</small></div>
        <div><b>${s.pioneerCells}</b><small>celle pioniere</small></div>
      </div>
      <div class="hint">Da tutti i tuoi dispositivi${s.rank ? ` · ${s.rank}° in classifica` : ''}.</div>`;
  }

  // ── Aggiornamenti dell'app Android ──

  private async maybeNotifyUpdate(force = false): Promise<void> {
    let info: UpdateInfo | null;
    try {
      info = await checkForUpdate(force);
    } catch (err) {
      if (force) this.toast(err instanceof Error ? err.message : 'Controllo non riuscito');
      return;
    }
    if (!info) {
      if (force) this.toast('Hai già l’ultima versione.');
      return;
    }
    // Mai durante un'uscita: lo si ripropone alla prossima apertura
    if (this.inRideMode && !force) return;
    if (!document.getElementById('onboarding')!.classList.contains('hidden')) return;
    this.showUpdateModal(info);
  }

  /** Sito: è arrivata una versione nuova, ma la pagina aperta usa ancora la vecchia. */
  private maybeShowWebUpdate(): void {
    if (!this.webUpdateReady || this.inRideMode) return; // durante un'uscita non si ricarica
    if (!document.getElementById('modal')!.classList.contains('hidden')) return;
    this.webUpdateReady = false;
    const card = this.openModal(`
      <div class="onboarding-art">⬆️🐜</div>
      <h2>Nuova versione di CicloAnts</h2>
      <p>Ricarica la pagina per usarla. Uscite e profilo restano.</p>
      <div class="btn-row">
        <button id="btn-web-later" class="btn-secondary">Più tardi</button>
        <button id="btn-web-reload" class="btn-primary">Ricarica</button>
      </div>`);
    card.querySelector('#btn-web-later')!.addEventListener('click', () => this.closeModal());
    card.querySelector('#btn-web-reload')!.addEventListener('click', () => window.location.reload());
  }

  private showUpdateModal(info: UpdateInfo): void {
    const when = info.publishedAt ? new Date(info.publishedAt).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' }) : '';
    const card = this.openModal(`
      <div class="onboarding-art">⬆️🐜</div>
      <h2>Nuova versione disponibile</h2>
      <p>È uscita la build <b>${info.latestBuild}</b>${when ? ` (${when})` : ''}; tu hai la <b>${info.installedBuild}</b>.</p>
      <p class="hint">Si installa sopra quella attuale: uscite, profilo e impostazioni restano. Dopo il download tocca il file per installarlo.</p>
      <div class="btn-row">
        <button id="btn-upd-later" class="btn-secondary">Più tardi</button>
        <button id="btn-upd-go" class="btn-primary">Scarica</button>
      </div>`);
    card.querySelector('#btn-upd-later')!.addEventListener('click', () => this.closeModal());
    card.querySelector('#btn-upd-go')!.addEventListener('click', () => {
      this.closeModal();
      void openApkDownload(info.apkUrl);
    });
  }

  // ── Profilo su più dispositivi e backup ──

  private openModal(html: string): HTMLElement {
    const card = document.getElementById('modal-card')!;
    card.innerHTML = html;
    document.getElementById('modal')!.classList.remove('hidden');
    return card;
  }

  /**
   * Spiegazioni brevi mostrate una sola volta, la prima volta che servono (invece di un benvenuto
   * lungo): profilo all'apertura di Profilo, mappa quando compaiono le celle vere, SOS alla prima uscita
   * (e subito dopo, su iPhone, come non far fermare la registrazione). Restituisce true se l'ha mostrata;
   * `then` parte quando la si chiude.
   */
  private showTipOnce(key: 'profile' | 'map' | 'sos' | 'iphone', then?: () => void): boolean {
    if (!this.settings.onboardingDone || this.settings.tipsSeen?.includes(key)) return false;
    if (!document.getElementById('modal')!.classList.contains('hidden')) return false; // si riproverà
    const tips: Record<typeof key, string> = {
      profile: `
        <div class="onboarding-art">🙂</div>
        <h2>Il tuo profilo</h2>
        <p>Qui scegli il nome che compare in classifica, salvi il backup e porti il profilo su altri dispositivi con un QR.</p>
        <p class="hint">Il nome lo decidi tu: nessun dato personale.</p>`,
      map: `
        <div class="onboarding-art"><span class="legend-ramp legend-ramp-big"></span></div>
        <h2>Come leggere la mappa</h2>
        <p>Più ciclistɜ passano da una strada, più si colora: da <span class="c-blue">azzurro</span> a <span class="c-red">rosso</span>. In <span class="c-violet">viola</span> le piste ciclabili ufficiali.</p>
        <p class="hint">Le gocce con la punta indicano il verso in cui una strada è stata pedalata; i pallini tondi, i due sensi.</p>`,
      sos: `
        <div class="onboarding-art"><span class="onb-sos">SOS</span></div>
        <h2>Il tasto SOS</h2>
        <p>In strada lɜ ciclistɜ subiscono spesso soprusi, e chi fa sport all'aperto rischia molestie e aggressioni. Qui in Pedala il tasto SOS è sempre a portata di pollice.</p>
        <p class="hint">Tienilo premuto 1,5 secondi: posizione anche senza rete, 112, SMS alla persona di fiducia scelta nel Profilo, sirena. Non parte niente da solo.</p>`,
      iphone: `
        <div class="onboarding-art">📱</div>
        <h2>Su iPhone</h2>
        <p>iPhone ferma il GPS delle pagine web quando lo schermo si spegne: durante l'uscita <b>non bloccarlo</b> con il tasto laterale. Noi lo teniamo acceso; se si spegne lo stesso, metti <i>Blocco automatico</i> su <i>Mai</i> in Impostazioni › Schermo e luminosità.</p>
        ${this.addToHomeHint()}`,
    };
    this.settings.tipsSeen = [...(this.settings.tipsSeen ?? []), key];
    void localStore.saveSettings(this.settings);
    const card = this.openModal(`${tips[key]}<div class="btn-row"><button id="btn-tip-ok" class="btn-primary">Capito</button></div>`);
    card.querySelector('#btn-tip-ok')!.addEventListener('click', () => {
      this.closeModal();
      then?.();
    });
    return true;
  }

  /** Su iPhone fuori dalla schermata Home: come aggiungerla (si apre a tutto schermo, come un'app). */
  private addToHomeHint(): string {
    if (!isIOS() || isStandalone()) return '';
    return `<p class="hint">Consiglio: aggiungi CicloAnts alla schermata Home. In Safari tocca <b>Condividi</b> (il quadrato con la freccia in su), poi <b>Aggiungi alla schermata Home</b>: si apre a tutto schermo, come un'app.</p>`;
  }

  private closeModal(): void {
    document.getElementById('modal')!.classList.add('hidden');
    document.getElementById('modal-card')!.innerHTML = '';
  }

  private showProfileQr(): void {
    const code = exportRecoveryCode(this.identity);
    const card = this.openModal(`
      <h2>Il QR del tuo profilo</h2>
      <p>Inquadralo dall'altro dispositivo con <b>Profilo → Inquadra QR</b>: diventerà <b>${escapeHtml(this.identity.alias)}</b>.</p>
      <p class="hint">⚠️ Chi inquadra questo codice può pedalare a nome tuo. Mostralo solo ai tuoi dispositivi.</p>
      <button class="qr-box qr-hidden" id="qr-box" aria-label="Tocca per mostrare il QR">${qrSvg(code)}<span>Tocca per mostrare</span></button>
      <div class="btn-row"><button id="btn-modal-close" class="btn-primary">Fatto</button></div>`);
    card.querySelector('#qr-box')!.addEventListener('click', (e) => (e.currentTarget as HTMLElement).classList.remove('qr-hidden'));
    card.querySelector('#btn-modal-close')!.addEventListener('click', () => this.closeModal());
  }

  private async scanProfileQr(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      this.toast('Fotocamera non disponibile qui: usa “Senza fotocamera” e incolla il codice.');
      return;
    }
    const abort = new AbortController();
    const card = this.openModal(`
      <h2>Inquadra il QR</h2>
      <p class="hint">Sull'altro dispositivo: Profilo → Mostra QR, poi tocca il riquadro per scoprirlo.</p>
      <video class="qr-video" muted></video>
      <div class="btn-row"><button id="btn-modal-close" class="btn-secondary">Annulla</button></div>`);
    card.querySelector('#btn-modal-close')!.addEventListener('click', () => {
      abort.abort();
      this.closeModal();
    });
    try {
      const text = await scanQr(card.querySelector('video')!, abort.signal);
      this.closeModal();
      await this.adoptProfileCode(text);
    } catch (err) {
      if (abort.signal.aborted) return;
      this.closeModal();
      const denied = err instanceof DOMException && err.name === 'NotAllowedError';
      this.toast(denied ? 'Serve il permesso della fotocamera per leggere il QR.' : 'Fotocamera non disponibile.');
    }
  }

  /** Adotta su questo dispositivo il profilo contenuto in un codice CA2-…, dopo conferma. */
  private async adoptProfileCode(code: string): Promise<boolean> {
    const clean = code.trim();
    if (!clean.startsWith('CA2-')) {
      this.toast('Questo non è un codice profilo di CicloAnts.');
      return false;
    }
    if (recoveryCodeMatches(clean, this.identity)) {
      this.toast('Questo dispositivo usa già questo profilo.');
      return false;
    }
    const alias = recoveryCodeAlias(clean);
    const ok = confirm(
      `Usare qui il profilo «${alias}»?\n\n` +
        `Il profilo attuale «${this.identity.alias}» verrà sostituito su questo dispositivo: ` +
        `le uscite salvate qui restano, ma da ora i depositi andranno a «${alias}».`
    );
    if (!ok) return false;
    try {
      this.identity = await importRecoveryCode(clean);
      this.sync = createSyncAdapter(this.settings.apiBaseUrl, async () => this.identity);
      this.renderSheetContent();
      this.toast(`Ora sei «${this.identity.alias}» anche qui.`);
      return true;
    } catch (err) {
      this.toast(err instanceof Error ? err.message : 'Codice non valido');
      return false;
    }
  }

  private async exportBackup(): Promise<void> {
    const backup = buildBackup(
      exportRecoveryCode(this.identity),
      this.identity.alias,
      this.settings,
      await localStore.getAllRides(),
      await localStore.getAllPoiDrafts()
    );
    const d = new Date();
    const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    try {
      await saveTextFile(`cicloants-backup-${stamp}.json`, JSON.stringify(backup), 'application/json');
      this.toast(`Backup pronto: ${backup.rides.length} uscite.`);
    } catch (err) {
      this.toast(err instanceof Error ? err.message : 'Esportazione non riuscita');
    }
  }

  private async importBackup(file: File): Promise<void> {
    let backup;
    try {
      backup = parseBackup(await file.text());
    } catch (err) {
      this.toast(err instanceof Error ? err.message : 'File non valido');
      return;
    }
    const existing = await localStore.getAllRides();
    const newRides = ridesToMerge(backup.rides, new Set(existing.map((r) => r.id)));
    const existingPoi = new Set((await localStore.getAllPoiDrafts()).map((p) => p.id));
    const newPoi = backup.poiDrafts.filter((p) => !existingPoi.has(p.id));
    const sameProfile = !backup.identityCode || recoveryCodeMatches(backup.identityCode, this.identity);
    const when = backup.exportedAt ? new Date(backup.exportedAt).toLocaleDateString('it-IT') : '';

    if (!confirm(`Backup del ${when}: ${newRides.length} uscite nuove da aggiungere (${backup.rides.length - newRides.length} già presenti). Procedere?`)) {
      return;
    }
    for (const r of newRides) await localStore.saveRide(r);
    for (const p of newPoi) await localStore.savePoiDraft(p);
    // Impostazioni: si tengono server e benvenuto di questo dispositivo
    this.settings = {
      ...this.settings,
      ...backup.settings,
      apiBaseUrl: this.settings.apiBaseUrl,
      onboardingDone: true,
    };
    await localStore.saveSettings(this.settings);

    this.rides = await localStore.getAllRides();
    this.updateRidesBadge();
    this.renderSheetContent();
    this.toast(`${newRides.length} uscite ripristinate.`);

    if (!sameProfile) await this.adoptProfileCode(backup.identityCode);
  }

  private async saveAlias(): Promise<void> {
    const alias = (document.getElementById('inp-alias') as HTMLInputElement).value.trim();
    if (alias.length < 3) {
      this.toast('Almeno 3 caratteri.');
      return;
    }
    try {
      const saved = await this.sync.setAlias(alias);
      this.identity = { ...this.identity, alias: saved };
      await localStore.saveIdentity(this.identity);
      this.toast(`Ora in classifica sei "${saved}".`);
      this.renderSheetContent();
    } catch (err) {
      this.toast(err instanceof Error ? err.message : 'Pseudonimo non salvato');
    }
  }

  // ── Come funziona ──

  private renderInfoSheet(body: HTMLElement): void {
    body.innerHTML = `<article class="md">${renderMarkdown(teoriaMd)}</article>
      <p class="hint">Questo testo è anche su GitHub: <a href="https://github.com/cicloants/cicloants/blob/main/docs/teoria.md" target="_blank" rel="noopener">docs/teoria.md</a>.</p>
      <p class="hint">CicloAnts è software libero, con licenza <a href="https://github.com/cicloants/cicloants/blob/main/LICENSE" target="_blank" rel="noopener">AGPL-3.0</a>: il codice è su <a href="https://github.com/cicloants/cicloants" target="_blank" rel="noopener">GitHub</a>, e chi ne pubblica una versione modificata deve condividerne il codice. Per segnalazioni, idee o collaborazioni: <a href="https://cicloants.github.io/#contatti" target="_blank" rel="noopener">scrivici</a>.</p>`;
  }

  // ── Profilo ──

  private renderProfileSheet(body: HTMLElement): void {
    body.innerHTML = `
      <div class="card">
        <strong>Il tuo nome su CicloAnts</strong>
        <div class="search-row">
          <input id="inp-alias" type="text" maxlength="24" value="${escapeAttr(this.identity.alias)}" />
          <button id="btn-save-alias" class="btn-secondary">Salva</button>
        </div>
        <p class="hint">Solo uno pseudonimo, da 3 a 24 caratteri. Nessuna email, nessuna password: il profilo è una chiave anonima che vive su questo dispositivo.</p>
      </div>

      <div class="card">
        <strong>Non perdere il tuo profilo</strong>
        <p class="hint">Profilo e uscite vivono solo su questo dispositivo: se cancelli i dati del browser o cambi telefono, senza una copia li perdi. Salva il backup (un file) in un posto tuo: contiene la tua chiave.</p>
        <div class="btn-row">
          <button id="btn-export-all" class="btn-primary">Salva il backup</button>
          <button id="btn-import-all" class="btn-secondary">Ripristina</button>
        </div>
        <input id="inp-backup-file" type="file" accept=".json,application/json" hidden />
      </div>

      <div class="card">
        <strong>Stesso profilo su più dispositivi</strong>
        <p class="hint">Sul dispositivo col profilo da tenere premi <b>Mostra QR</b>, sull'altro premi <b>Inquadra QR</b>.</p>
        <div class="btn-row">
          <button id="btn-show-qr" class="btn-secondary">Mostra QR</button>
          <button id="btn-scan-qr" class="btn-secondary">Inquadra QR</button>
        </div>
        <details class="more">
          <summary>Senza fotocamera</summary>
          <div class="btn-row"><button id="btn-copy-recovery" class="btn-secondary">Copia il codice del profilo</button></div>
          <div class="search-row">
            <input id="inp-import-code" type="text" placeholder="Incolla un codice CA2-…" />
            <button id="btn-import-code" class="btn-secondary">Usa</button>
          </div>
        </details>
      </div>

      <div class="card">
        <strong>Contatto SOS</strong>
        <p class="hint">In Pedala tieni premuto <strong>SOS</strong> 1,5 s: posizione in grande, 112, SMS con la posizione a questo contatto, sirena e flash. Il contatto resta solo sul telefono.</p>
        <label class="field">
          <span>Nome</span>
          <input id="inp-sos-name" type="text" value="${escapeAttr(this.settings.emergencyLabel)}" />
        </label>
        <label class="field">
          <span>Telefono per SMS posizione</span>
          <input id="inp-sos-phone" type="tel" placeholder="+39 333 1234567" value="${escapeAttr(this.settings.emergencyPhone)}" />
        </label>
        <button id="btn-save-settings" class="btn-primary">Salva contatto</button>
      </div>

      <div class="card">
        <strong>Privacy</strong>
        <label class="field">
          <span>Taglio di inizio e fine traccia: <strong id="trim-val">${this.settings.endpointTrimMeters} m</strong></span>
          <input id="inp-trim" type="range" min="100" max="800" step="50" value="${this.settings.endpointTrimMeters}" />
        </label>
        <p class="hint">Cosa sa il server: le celle già tagliate, con il verso di percorrenza (senza orari né ordine di passaggio), i tuoi totali per la classifica e, per 30 giorni, quali celle sono arrivate dal tuo profilo anonimo, così i feromoni finti si possono togliere. Nessun indirizzo IP, nessuna email. Tetto: circa 100 km di feromoni al giorno (32 km il primo giorno); il resto parte il giorno dopo.</p>
      </div>

      <div class="card">
        <strong>Preferenze</strong>
        <label class="field">
          <span>Mappa</span>
          <select id="inp-theme">
            <option value="auto" ${this.settings.mapTheme === 'auto' ? 'selected' : ''}>Automatica (scura dal tramonto all’alba)</option>
            <option value="day" ${this.settings.mapTheme === 'day' ? 'selected' : ''}>Sempre chiara</option>
            <option value="night" ${this.settings.mapTheme === 'night' ? 'selected' : ''}>Sempre scura</option>
          </select>
        </label>
        ${
          isNativeApp()
            ? `<label class="field">
          <span>Schermo in Pedala</span>
          <select id="inp-screen">
            <option value="auto" ${this.settings.screenOn !== 'always' ? 'selected' : ''}>Acceso solo navigando un percorso (consuma meno)</option>
            <option value="always" ${this.settings.screenOn === 'always' ? 'selected' : ''}>Sempre acceso</option>
          </select>
        </label>`
            : ''
        }
        <p class="hint">${
          isNativeApp()
            ? 'Stai usando l’app Android: la registrazione continua anche a schermo spento (notifica “CicloAnts sta registrando”). Se il telefono la interrompe, togli CicloAnts dall’ottimizzazione batteria.'
            : isIOS()
              ? 'Su iPhone la registrazione funziona solo a schermo acceso (lo teniamo acceso noi): durante l’uscita non bloccarlo con il tasto laterale. Se si spegne lo stesso, metti Blocco automatico su Mai in Impostazioni › Schermo e luminosità. Per ora non esiste un’app per iPhone.'
              : 'Nel browser la registrazione funziona solo a schermo acceso (lo teniamo acceso noi). Per registrare a schermo spento installa l’app Android.'
        }</p>
        ${this.addToHomeHint()}
        <div class="btn-row">
          ${isNativeApp() || isIOS() ? '' : '<a class="btn-secondary btn-link" href="https://github.com/cicloants/cicloants/releases/tag/dev" target="_blank" rel="noopener">Scarica l’app Android</a>'}
          <button id="btn-replay-onboarding" class="btn-secondary">Rivedi l’introduzione</button>
        </div>
      </div>

      ${
        isNativeApp()
          ? `<div class="card">
        <strong>App</strong>
        <p class="hint">Versione installata: build <b id="app-build">…</b>. All'apertura l'app ti avvisa se ne è uscita una nuova. <a href="${RELEASE_PAGE}" target="_blank" rel="noopener">Pagina dei download</a></p>
        <div class="btn-row"><button id="btn-check-update" class="btn-secondary">Controlla aggiornamenti</button></div>
      </div>`
          : ''
      }

      <details class="card advanced">
        <summary><strong>Avanzate</strong></summary>
        <p class="hint">Impostazioni tecniche: cambiale solo se sai cosa fanno.</p>
        <label class="field">
          <span>Server della colonia (URL API; vuoto = solo su questo telefono)</span>
          <div class="search-row">
            <input id="inp-api" type="url" placeholder="https://cicloants-api.tuodominio.workers.dev" value="${escapeAttr(this.settings.apiBaseUrl)}" />
            <button id="btn-save-api" class="btn-secondary">Salva</button>
          </div>
        </label>
        <div class="hint">Impronta del profilo: <code>${this.identity.publicKeyHash.slice(0, 12)}…</code> · Uscite salvate: <strong>${this.rides.length}</strong> · Bozze POI: <strong>${this.drafts.filter((d) => d.status === 'draft').length}</strong></div>
        <div class="btn-row">
          <button id="btn-clear-phero" class="btn-secondary">Svuota cache feromoni</button>
        </div>
        <p class="hint">La cache contiene le celle già scaricate per vederle anche senza rete: svuotarla non cancella nulla dal server.</p>
        <details class="more">
          <summary>Ricomincia da zero</summary>
          <p class="hint">Crea un profilo nuovo su questo dispositivo. Il vecchio resta in classifica ma non potrai più usarlo, se non hai un backup o il suo QR.</p>
          <button id="btn-new-identity" class="btn-danger">Nuovo profilo</button>
        </details>
      </details>
    `;

    document.getElementById('btn-save-alias')!.addEventListener('click', () => void this.saveAlias());
    document.getElementById('btn-check-update')?.addEventListener('click', () => void this.maybeNotifyUpdate(true));
    void installedBuild().then((b) => {
      const el = document.getElementById('app-build');
      if (el) el.textContent = b === null ? '?' : String(b);
    });
    document.getElementById('btn-show-qr')!.addEventListener('click', () => this.showProfileQr());
    document.getElementById('btn-scan-qr')!.addEventListener('click', () => void this.scanProfileQr());
    document.getElementById('btn-export-all')!.addEventListener('click', () => void this.exportBackup());
    const fileInput = document.getElementById('inp-backup-file') as HTMLInputElement;
    document.getElementById('btn-import-all')!.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const f = fileInput.files?.[0];
      fileInput.value = '';
      if (f) void this.importBackup(f);
    });

    document.getElementById('btn-copy-recovery')!.addEventListener('click', async () => {
      const code = exportRecoveryCode(this.identity);
      try {
        await navigator.clipboard.writeText(code);
        this.toast('Codice di recupero copiato! Conservalo in un posto sicuro.');
      } catch {
        window.prompt('Copia questo codice di recupero:', code);
      }
    });

    document.getElementById('btn-new-identity')!.addEventListener('click', async () => {
      if (!confirm('Creare un profilo nuovo? Senza backup o QR del profilo attuale, non potrai più tornarci.')) return;
      this.identity = await generateIdentity();
      this.sync = createSyncAdapter(this.settings.apiBaseUrl, async () => this.identity);
      this.renderSheetContent();
      this.toast(`Nuova identità creata: ${this.identity.alias}`);
    });

    document.getElementById('btn-import-code')!.addEventListener('click', () => {
      const code = (document.getElementById('inp-import-code') as HTMLInputElement).value;
      void this.adoptProfileCode(code);
    });

    document.getElementById('inp-theme')!.addEventListener('change', async (e) => {
      this.settings.mapTheme = (e.target as HTMLSelectElement).value as AppSettings['mapTheme'];
      delete this.settings.themeOverride;
      await localStore.saveSettings(this.settings);
      this.applyTheme();
    });
    document.getElementById('btn-replay-onboarding')!.addEventListener('click', () => this.showOnboarding());

    document.getElementById('inp-trim')!.addEventListener('input', (e) => {
      document.getElementById('trim-val')!.textContent = `${(e.target as HTMLInputElement).value} m`;
    });
    // Il taglio si salva da solo appena lo si lascia
    document.getElementById('inp-trim')!.addEventListener('change', async (e) => {
      this.settings.endpointTrimMeters = Number((e.target as HTMLInputElement).value);
      await localStore.saveSettings(this.settings);
      this.toast(`Taglio di inizio e fine traccia: ${this.settings.endpointTrimMeters} m`);
    });
    document.getElementById('btn-save-api')!.addEventListener('click', async () => {
      this.settings.apiBaseUrl = (document.getElementById('inp-api') as HTMLInputElement).value.trim();
      await localStore.saveSettings(this.settings);
      this.sync = createSyncAdapter(this.settings.apiBaseUrl, async () => this.identity);
      this.updateSyncBadge();
      this.toast('Server salvato');
      this.refreshPheromones();
      void this.processPendingUploads();
    });

    document.getElementById('inp-screen')?.addEventListener('change', (e) => {
      this.settings.screenOn = (e.target as HTMLSelectElement).value === 'always' ? 'always' : 'auto';
      void localStore.saveSettings(this.settings);
      this.toast(this.settings.screenOn === 'always' ? 'In Pedala lo schermo resterà sempre acceso.' : 'In Pedala lo schermo resta acceso solo navigando un percorso.');
    });
    document.getElementById('btn-save-settings')!.addEventListener('click', async () => {
      this.settings.emergencyLabel = (document.getElementById('inp-sos-name') as HTMLInputElement).value.trim();
      this.settings.emergencyPhone = (document.getElementById('inp-sos-phone') as HTMLInputElement).value.trim();
      await localStore.saveSettings(this.settings);
      this.toast('Contatto SOS salvato');
    });

    document.getElementById('btn-clear-phero')!.addEventListener('click', async () => {
      if (!confirm('Svuotare la cache dei feromoni su questo telefono?')) return;
      await localStore.clearPheromoneCells();
      this.refreshPheromones();
      this.toast('Cache feromoni svuotata.');
    });
  }

  // ───────────────────────────── Pedala / registrazione ─────────────────────────────

  private async enterRideMode(resume?: ActiveRide): Promise<void> {
    if (this.inRideMode) return;
    this.inRideMode = true;
    const iphoneTip = () => {
      if (isIOS() && !isNativeApp()) this.showTipOnce('iphone');
    };
    if (!this.showTipOnce('sos', iphoneTip)) iphoneTip();
    document.getElementById('app')!.classList.add('in-ride');
    document.getElementById('sheet')!.classList.add('hidden');
    document.getElementById('tab-bar')!.classList.add('hidden');
    document.getElementById('top-bar')!.classList.add('hidden');
    document.getElementById('map-legend')!.classList.add('hidden');
    document.getElementById('nav-banner')!.classList.remove('hidden');
    document.getElementById('ride-controls')!.classList.remove('hidden');

    document.getElementById('nav-banner')!.classList.toggle('free-ride', !this.selectedRoute);
    document.getElementById('turn-row')!.classList.toggle('hidden', !this.selectedRoute);
    // La guida vocale annuncia le svolte: serve solo con un percorso
    document.getElementById('btn-voice')!.classList.toggle('hidden', !this.selectedRoute);
    this.updateVoiceButton();
    document.getElementById('ride-title')!.textContent = this.selectedRoute ? ` · ${this.selectedRoute.label}` : ' · Uscita libera';
    document.getElementById('ride-status')!.textContent = 'GPS…';
    document.getElementById('rec-dot')!.className = 'rec-dot is-weak';
    this.movingSec = 0;
    this.lastTelemetryMs = 0;
    this.rideVias = this.selectedRoute
      ? this.vias.map((v) => v.point).filter((p): p is LatLng => p !== null)
      : [];
    document.getElementById('tel-avg')!.textContent = '—';

    this.rideStartedAt = resume?.startedAt ?? Date.now();
    this.recordedCount = 0;
    this.recordedM = 0;
    this.lastPausedState = resume?.paused ?? false;
    this.updatePauseButton(this.lastPausedState);
    if (resume) this.onTrackChange(resume.points, resume.paused, true);

    await localStore.saveActiveRide({
      startedAt: this.rideStartedAt,
      points: resume?.points ?? [],
      paused: resume?.paused ?? false,
    });

    const here = this.navigator.getLastPosition();
    this.mapView.setMode('ride', here ?? undefined, this.navigator.getLastHeading());
    void this.navigator.startGps(
      this.selectedRoute,
      resume?.points ?? [],
      resume?.paused ?? false,
      this.keepScreenOnInRide()
    );
    this.toast(
      isNativeApp()
        ? 'Registrazione avviata: continua anche a schermo spento.'
        : isIOS()
          ? 'Registrazione avviata: non bloccare lo schermo (su iPhone il GPS si ferma a schermo spento).'
          : 'Registrazione avviata: tieni lo schermo acceso (nel browser il GPS si ferma a schermo spento).'
    );
  }

  /** Aggiorna km registrati e salva la registrazione in corso (throttling). */
  private onTrackChange(track: TrackPoint[], paused: boolean, forceSave = false): void {
    for (let i = Math.max(1, this.recordedCount); i < track.length; i++) {
      if (!track[i].segmentStart) this.recordedM += haversineM(track[i - 1], track[i]);
    }
    this.recordedCount = track.length;

    const now = Date.now();
    const pausedChanged = paused !== this.lastPausedState;
    this.lastPausedState = paused;
    // A schermo spento si salva subito una volta (l'app potrebbe venire chiusa dal sistema), poi a
    // intervalli: prima si riscriveva tutta la traccia a ogni posizione GPS, cioè ogni secondo
    const hidden = document.visibilityState === 'hidden';
    const justHidden = hidden && !this.savedOnHide;
    this.savedOnHide = hidden;
    if (forceSave || pausedChanged || justHidden || now - this.lastActiveSaveMs > ACTIVE_RIDE_SAVE_MS) {
      this.lastActiveSaveMs = now;
      void localStore.saveActiveRide({ startedAt: this.rideStartedAt, points: track, paused });
    }
  }

  private togglePause(): void {
    if (this.navigator.isPaused()) {
      this.navigator.resume();
      this.updatePauseButton(false);
      this.toast('Registrazione ripresa');
    } else {
      this.navigator.pause();
      this.updatePauseButton(true);
      this.toast('In pausa: la traccia non viene registrata');
    }
  }

  /**
   * Schermo acceso in Pedala. Nel browser serve sempre (a schermo spento il GPS si ferma); nell'app
   * Android la registrazione va avanti anche a schermo spento, quindi lo si tiene acceso solo
   * navigando un percorso (o se lo si chiede nel Profilo): è la voce che consuma più batteria.
   */
  private keepScreenOnInRide(): boolean {
    if (!isNativeApp()) return true;
    return this.settings.screenOn === 'always' || this.selectedRoute !== null;
  }

  /** Guida vocale di svolta: spenta di default, si accende dal pulsante con l'altoparlante. */
  private async toggleVoice(): Promise<void> {
    this.settings.voiceEnabled = !this.settings.voiceEnabled;
    this.navigator.setVoiceEnabled(this.settings.voiceEnabled);
    this.updateVoiceButton();
    await localStore.saveSettings(this.settings);
    if (this.settings.voiceEnabled) {
      this.navigator.say('Guida vocale attiva');
      this.toast('Guida vocale attiva: ti avviso prima delle svolte (la radio si abbassa mentre parlo).');
    } else {
      window.speechSynthesis?.cancel();
      this.toast('Guida vocale spenta');
    }
  }

  private updateVoiceButton(): void {
    const btn = document.getElementById('btn-voice')!;
    const on = this.settings.voiceEnabled;
    btn.innerHTML = `<svg class="ico" width="22" height="22" aria-hidden="true"><use href="#i-${on ? 'volume' : 'volume-off'}"/></svg>`;
    btn.title = on ? 'Spegni la guida vocale' : 'Accendi la guida vocale';
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('aria-pressed', String(on));
    btn.classList.toggle('is-on', on);
  }

  private updatePauseButton(paused: boolean): void {
    const btn = document.getElementById('btn-pause-ride')!;
    // Icone SVG: i glifi ⏸/▶ non sono presenti in tutti i font di sistema
    btn.innerHTML = paused
      ? '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M7 4l13 8-13 8z" fill="currentColor"/></svg>'
      : '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><rect x="5" y="4" width="5" height="16" rx="1" fill="currentColor"/><rect x="14" y="4" width="5" height="16" rx="1" fill="currentColor"/></svg>';
    btn.title = paused ? 'Riprendi registrazione' : 'Pausa registrazione';
    btn.classList.toggle('is-paused', paused);
  }

  /** Stop a doppio tocco: un urto sul manubrio non deve chiudere l'uscita. */
  private handleStopTap(): void {
    const btn = document.getElementById('btn-stop-ride')!;
    if (Date.now() < this.stopArmedUntil) {
      this.stopArmedUntil = 0;
      btn.classList.remove('armed');
      btn.textContent = 'Stop';
      void this.exitRideMode();
      return;
    }
    this.stopArmedUntil = Date.now() + 3000;
    btn.classList.add('armed');
    btn.textContent = 'Fine';
    navigator.vibrate?.(60);
    window.setTimeout(() => {
      if (Date.now() >= this.stopArmedUntil) {
        btn.classList.remove('armed');
        btn.textContent = 'Stop';
      }
    }, 3100);
  }

  private async exitRideMode(): Promise<void> {
    const track = this.navigator.getTrack();
    this.navigator.stop();
    this.inRideMode = false;
    document.getElementById('app')!.classList.remove('in-ride');
    document.getElementById('nav-banner')!.classList.add('hidden');
    document.getElementById('offroute-pill')!.classList.add('hidden');
    document.getElementById('ride-controls')!.classList.add('hidden');
    document.getElementById('radio-drawer')!.classList.add('hidden');
    document.getElementById('quick-poi-strip')!.classList.add('hidden');
    document.getElementById('tab-bar')!.classList.remove('hidden');
    document.getElementById('top-bar')!.classList.remove('hidden');
    document.getElementById('map-legend')!.classList.remove('hidden');
    this.mapView.setMode('planning');

    const ride = await this.saveRideForReview(track, this.rideStartedAt);
    await localStore.clearActiveRide();
    if (ride) {
      this.mapView.setRecordedTrack(ride.points);
      this.openSheet('rides');
    } else {
      this.mapView.setRecordedTrack([]);
      this.toast('Nessun punto GPS registrato.');
      this.openSheet('plan');
    }
  }

  private async saveRideForReview(track: TrackPoint[], startedAt: number): Promise<RideRecord | null> {
    if (track.length < 2) return null;
    const stats = trackStats(track);
    const ride: RideRecord = {
      id: crypto.randomUUID(),
      startedAt: track[0]?.ts ?? startedAt,
      endedAt: track[track.length - 1].ts,
      points: track,
      distanceM: stats.distanceM,
      movingTimeSec: stats.movingTimeSec,
      status: 'review',
      quality: 1,
      source: 'gps',
    };
    await localStore.saveRide(ride);
    this.rides.unshift(ride);
    this.updateRidesBadge();
    return ride;
  }

  /** All'avvio: c'è una registrazione rimasta a metà (crash, browser chiuso, batteria)? */
  private async checkInterruptedRide(): Promise<void> {
    const active = await localStore.getActiveRide();
    if (!active) return;
    if (active.points.length === 0) {
      await localStore.clearActiveRide();
      return;
    }
    const km = trackStats(active.points).distanceM;
    const when = new Date(active.startedAt).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' });
    const resume = confirm(
      `Hai una registrazione interrotta (${formatDistance(km)}, iniziata ${when}).\n\nOK = riprendi la registrazione\nAnnulla = chiudila e salvala tra le uscite`
    );
    if (resume) {
      await this.enterRideMode(active);
    } else {
      await this.saveRideForReview(active.points, active.startedAt);
      await localStore.clearActiveRide();
      this.toast('Uscita salvata: la trovi in “Uscite”.');
    }
  }

  private async dropQuickPoi(category: PoiCategory): Promise<void> {
    const pos = this.navigator.getLastPosition();
    if (!pos) {
      this.toast('Aspetto il primo segnale GPS…');
      return;
    }
    const draft: PoiDraft = {
      id: crypto.randomUUID(),
      lat: pos.lat,
      lng: pos.lng,
      heading: this.navigator.getLastHeading(),
      category,
      note: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'draft',
    };
    await localStore.savePoiDraft(draft);
    this.drafts.unshift(draft);
    this.mapView.setDraftPois(this.drafts);
    this.updateRidesBadge();

    navigator.vibrate?.([80, 40, 80]);
    this.playShortBeep(880, 120);
    this.toast(`${POI_META[category].icon} Segnalazione salvata! Completala in “Uscite” quando scendi.`);
  }

  // ───────────────────────────── SOS ─────────────────────────────

  private openSosModal(): void {
    const fill = (pos: LatLng | null) => {
      if (!pos) {
        document.getElementById('sos-pluscode')!.textContent = '—';
        document.getElementById('sos-latlng')!.textContent = 'Cerco la posizione GPS…';
        return;
      }
      const plusCode = encodePlusCode(pos.lat, pos.lng);
      document.getElementById('sos-pluscode')!.textContent = plusCode;
      document.getElementById('sos-latlng')!.textContent = `${pos.lat.toFixed(6)}, ${pos.lng.toFixed(6)}`;
      const msg = `SOS CicloAnts! Ho bisogno di aiuto. Posizione: ${pos.lat.toFixed(6)}, ${pos.lng.toFixed(6)} (Plus Code: ${plusCode}) https://www.openstreetmap.org/?mlat=${pos.lat.toFixed(6)}&mlon=${pos.lng.toFixed(6)}#map=17/${pos.lat.toFixed(6)}/${pos.lng.toFixed(6)}`;
      const phone = this.settings.emergencyPhone.replace(/\s+/g, '');
      (document.getElementById('sos-sms-link') as HTMLAnchorElement).href = phone
        ? `sms:${encodeURIComponent(phone)}?body=${encodeURIComponent(msg)}`
        : `sms:?body=${encodeURIComponent(msg)}`;
    };

    const last = this.navigator.getLastPosition();
    fill(last);
    if (!last) {
      this.getCurrentPosition().then(fill).catch(() => {
        document.getElementById('sos-latlng')!.textContent = 'Posizione non disponibile: chiama il 112.';
      });
    }
    document.getElementById('sos-modal')!.classList.remove('hidden');
    navigator.vibrate?.([200, 100, 200]);
  }

  private closeSosModal(): void {
    this.stopSiren();
    const modal = document.getElementById('sos-modal')!;
    modal.classList.remove('flashing');
    modal.classList.add('hidden');
  }

  private toggleSiren(): void {
    if (this.sirenOsc) {
      this.stopSiren();
      return;
    }
    try {
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(1100, ctx.currentTime);
      gain.gain.value = 0.25;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      const iv = window.setInterval(() => {
        if (!this.sirenOsc) {
          window.clearInterval(iv);
          return;
        }
        const f = Math.round(osc.frequency.value) === 1100 ? 1650 : 1100;
        osc.frequency.setValueAtTime(f, ctx.currentTime);
      }, 320);
      this.sirenCtx = ctx;
      this.sirenOsc = osc;
    } catch {
      this.toast('Audio non disponibile');
    }
  }

  private stopSiren(): void {
    try {
      this.sirenOsc?.stop();
      void this.sirenCtx?.close();
    } catch {
      // Ignora
    }
    this.sirenOsc = null;
    this.sirenCtx = null;
  }

  private playShortBeep(freq: number, durationMs: number): void {
    try {
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      gain.gain.value = 0.12;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      window.setTimeout(() => {
        osc.stop();
        void ctx.close();
      }, durationMs);
    } catch {
      // Audio opzionale
    }
  }

  // ───────────────────────────── Posizione ─────────────────────────────

  private getCurrentPosition(): Promise<LatLng> {
    return new Promise((resolve, reject) => {
      if (!('geolocation' in navigator)) {
        reject(new Error('Geolocalizzazione non disponibile'));
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
        (err) => reject(new Error(`GPS: ${err.message}`)),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }
      );
    });
  }

  private locateOnce(): void {
    this.getCurrentPosition()
      .then((ll) => {
        this.mapView.updateBikePosition(ll, 0, 0, false);
        this.mapView.centerOn(ll, 16);
      })
      .catch((err) => this.toast(err instanceof Error ? err.message : 'Posizione non disponibile'));
  }

  /** All'avvio centra la mappa su di te solo se il permesso è già stato dato (nessun popup a sorpresa). */
  private async centerOnUserIfAllowed(): Promise<void> {
    try {
      const status = await navigator.permissions?.query({ name: 'geolocation' as PermissionName });
      if (status?.state === 'granted') {
        const ll = await this.getCurrentPosition();
        if (!this.inRideMode) {
          this.mapView.updateBikePosition(ll, 0, 0, false);
          this.mapView.centerOn(ll, 15);
        }
      }
    } catch {
      // Permissions API non disponibile: si resta sulla vista predefinita
    }
  }

  private async handleAutoReroute(from: LatLng, destination: LatLng): Promise<void> {
    this.toast('Fuori percorso: ricalcolo con BRouter...');
    try {
      const routes = await this.planWithColony([from, ...this.rideVias, destination]);
      const rerouted = rankRoutes(routes, this.routeCells, this.settings.alpha);
      if (rerouted.length > 0 && this.inRideMode) {
        this.selectedRoute = rerouted[0];
        this.mapView.setRoute(rerouted[0]);
        this.navigator.updateRoute(rerouted[0]);
      }
    } catch {
      this.toast('Impossibile ricalcolare ora (controlla la rete).');
    }
  }

  private async handleUpvotePoi(poiId: string): Promise<void> {
    if (this.sync.mode === 'local') {
      this.toast('Il voto funziona quando il backend condiviso è collegato.');
      return;
    }
    try {
      const res = await this.sync.upvotePoi(poiId);
      const poi = this.communityPois.find((p) => p.id === poiId);
      if (poi) poi.upvotes = res.upvotes;
      this.mapView.setCommunityPois(this.communityPois);
      this.toast(res.voted ? 'Grazie! Voto registrato.' : 'Hai già votato questo punto.');
    } catch (err) {
      this.toast(err instanceof Error ? err.message : 'Errore nel voto');
    }
  }

  // ───────────────────────────── Badge & toast ─────────────────────────────

  /** Pallino accanto al nome: verde = colonia raggiungibile, rosso = no, grigio = solo locale. */
  private updateSyncBadge(): void {
    if (this.sync.mode !== 'remote') {
      this.setConnState('local');
      return;
    }
    void this.checkConnection();
  }

  private setConnState(state: 'ok' | 'down' | 'local' | 'checking'): void {
    const el = document.getElementById('sync-dot');
    if (!el) return;
    el.className = `conn-dot conn-${state}`;
    el.title = {
      ok: 'Collegato alla colonia: feromoni e classifica aggiornati',
      down: 'Colonia non raggiungibile: le uscite restano sul telefono e si depositano appena torna la rete',
      local: 'Nessun server configurato: tutto resta su questo dispositivo',
      checking: 'Verifica della connessione in corso',
    }[state];
  }

  private async checkConnection(): Promise<void> {
    if (this.sync.mode !== 'remote') return this.setConnState('local');
    if (!navigator.onLine) return this.setConnState('down');
    try {
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 8000);
      const res = await fetch(`${this.settings.apiBaseUrl.replace(/\/+$/, '')}/api/health`, { signal: ctrl.signal, cache: 'no-store' });
      window.clearTimeout(timer);
      this.setConnState(res.ok ? 'ok' : 'down');
    } catch {
      this.setConnState('down');
    }
  }

  /** Badge "Uscite": uscite da decidere + bozze POI da completare. */
  private updateRidesBadge(): void {
    const count =
      this.rides.filter((r) => r.status === 'review').length + this.drafts.filter((d) => d.status === 'draft').length;
    const badge = document.getElementById('rides-badge')!;
    badge.textContent = String(count);
    badge.classList.toggle('hidden', count === 0);
  }

  private toast(msg: string, ms = 3200): void {
    const el = document.getElementById('toast')!;
    el.textContent = msg;
    el.classList.remove('hidden');
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => el.classList.add('hidden'), ms);
  }
}

// ───────────────────────────── Helper ─────────────────────────────

function renderLeaderboard(lb: Leaderboard): string {
  if (lb.riders.length === 0) {
    return lb.period.length === 10
      ? '<p class="hint">Oggi nessuna formica ha ancora depositato feromoni: la prima uscita di oggi è la tua?</p>'
      : '<p class="hint">Ancora nessuna formica in classifica: deposita la prima uscita e apri la strada!</p>';
  }
  const medals = ['🥇', '🥈', '🥉'];
  const podium = lb.riders
    .slice(0, 3)
    .map(
      (r, i) => `
      <div class="podium-step podium-${i + 1} ${r.isMe ? 'is-me' : ''}">
        <div class="podium-medal">${medals[i]}</div>
        <div class="podium-name">${escapeHtml(r.alias)}</div>
        <div class="podium-km">${r.km.toFixed(1)} km</div>
      </div>`
    )
    .join('');
  const rest = lb.riders
    .slice(3)
    .map(
      (r, i) => `
      <li class="${r.isMe ? 'is-me' : ''}">
        <span class="lb-rank">${i + 4}</span>
        <span class="lb-name">${escapeHtml(r.alias)}</span>
        <span class="lb-km">${r.km.toFixed(1)} km</span>
      </li>`
    )
    .join('');
  const meInTop = lb.riders.some((r) => r.isMe);
  const me = lb.me && !meInTop
    ? `<p class="hint">Tu sei <strong>${lb.me.rank}°</strong> con ${lb.me.km.toFixed(1)} km e ${lb.me.pioneerCells} celle pioniere.</p>`
    : '';
  const table = lb.riders
    .map(
      (r) => `<tr class="${r.isMe ? 'is-me' : ''}"><td>${escapeHtml(r.alias)}</td><td>${r.rides}</td><td>${r.pioneerCells}</td></tr>`
    )
    .join('');
  return `
    <h4 class="lb-title">Più km</h4>
    <div class="podium">${podium}</div>
    ${rest ? `<ol class="lb-list">${rest}</ol>` : ''}
    ${me}
    <details class="lb-details"><summary>Uscite e celle pioniere</summary>
      <table class="lb-table"><thead><tr><th>Formica</th><th>Uscite</th><th>Pioniere</th></tr></thead><tbody>${table}</tbody></table>
    </details>
    ${renderBoards(lb)}`;
}

/** Classifiche secondarie: pedalata più lunga, più veloce (media), più uscite. */
function renderBoards(lb: Leaderboard): string {
  if (!lb.boards) return '';
  const medals = ['🥇', '🥈', '🥉'];
  const block = (title: string, rows: Array<{ alias: string; value: number; isMe: boolean }>, fmt: (v: number) => string, empty: string) => `
    <h4 class="lb-title">${title}</h4>
    ${
      rows.length
        ? `<ol class="lb-list lb-board">${rows
            .slice(0, 10)
            .map(
              (r, i) => `<li class="${r.isMe ? 'is-me' : ''}">
          <span class="lb-rank">${medals[i] ?? i + 1}</span>
          <span class="lb-name">${escapeHtml(r.alias)}</span>
          <span class="lb-km">${fmt(r.value)}</span>
        </li>`
            )
            .join('')}</ol>`
        : `<p class="hint">${empty}</p>`
    }`;
  return [
    block('Pedalata più lunga', lb.boards.longest, (v) => `${v.toFixed(1)} km`, 'Nessuna uscita in questo periodo.'),
    block(
      'Più veloce (velocità media)',
      lb.boards.fastest,
      (v) => `${v.toFixed(1)} km/h`,
      'Nessuna media ancora: contano le uscite depositate da ora in poi, dal browser o dall’app Android (almeno 5 minuti in movimento).'
    ),
    block('Più uscite', lb.boards.rides, (v) => `${Math.round(v)} ${Math.round(v) === 1 ? 'uscita' : 'uscite'}`, 'Nessuna uscita in questo periodo.'),
  ].join('');
}

interface Achievement {
  icon: string;
  title: string;
  desc: string;
  done: boolean;
}

/** Traguardi calcolati sul telefono dalle proprie uscite (il lato "gioco", senza dati al server). */
type ServerStats = { km: number; rides: number; cells: number; pioneerCells: number; rank: number };

function computeAchievements(rides: RideRecord[], srv: ServerStats | null = null): Achievement[] {
  const closed = rides.filter((r) => r.status !== 'review');
  const deposited = rides.filter((r) => r.status === 'deposited');
  // I totali del server contano anche le uscite fatte da altri dispositivi dello stesso profilo
  const km = Math.max(closed.reduce((n, r) => n + r.distanceM, 0) / 1000, srv?.km ?? 0);
  const pioneer = Math.max(deposited.reduce((n, r) => n + (r.pioneerCells || 0), 0), srv?.pioneerCells ?? 0);
  const closedCount = Math.max(closed.length, srv?.rides ?? 0);
  const depositedCount = Math.max(deposited.length, srv?.rides ?? 0);
  const night = closed.some((r) => {
    const h = new Date(r.startedAt).getHours();
    return h >= 21 || h < 6;
  });
  const dawn = closed.some((r) => {
    const h = new Date(r.startedAt).getHours();
    return h >= 5 && h < 7;
  });
  const rated = deposited.some((r) => r.quality !== 1);
  return [
    { icon: '🐣', title: 'Prima uscita', desc: 'Registra la tua prima uscita', done: closedCount >= 1 },
    { icon: '🐜', title: 'Prima traccia', desc: 'Deposita i feromoni di un’uscita', done: depositedCount >= 1 },
    { icon: '🧭', title: 'Formica esploratrice', desc: 'Passa per primə in una cella', done: pioneer >= 1 },
    { icon: '🗺️', title: 'Formica cartografa', desc: '100 celle pioniere', done: pioneer >= 100 },
    { icon: '🚲', title: '10 km', desc: '10 km registrati', done: km >= 10 },
    { icon: '🛣️', title: '100 km', desc: '100 km registrati', done: km >= 100 },
    { icon: '🌍', title: '1000 km', desc: '1000 km registrati', done: km >= 1000 },
    { icon: '🔁', title: 'Costanza', desc: '10 uscite', done: closedCount >= 10 },
    { icon: '🌙', title: 'Formica notturna', desc: 'Un’uscita partita dopo le 21', done: night },
    { icon: '🌅', title: 'Alba in sella', desc: 'Un’uscita partita tra le 5 e le 7', done: dawn },
    { icon: '⭐', title: 'Occhio critico', desc: 'Valuta un percorso ottimo o sconsigliato', done: rated },
  ];
}

function renderAchievements(rides: RideRecord[], srv: ServerStats | null = null): string {
  return computeAchievements(rides, srv)
    .map(
      (a) => `
      <div class="achv ${a.done ? 'done' : 'locked'}" title="${escapeAttr(a.desc)}">
        <div class="achv-icon">${a.done ? a.icon : '🔒'}</div>
        <div class="achv-title">${escapeHtml(a.title)}</div>
        <div class="achv-desc">${escapeHtml(a.desc)}</div>
      </div>`
    )
    .join('');
}

function rideTitle(r: RideRecord): string {
  if (r.label) {
    // Nomi dei file esportati da alcune app (es. Mi Fitness): "20261217Ciclismo all'aperto"
    const m = /^(\d{4})(\d{2})(\d{2})\s*(.*)$/.exec(r.label);
    if (m) {
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      const day = d.toLocaleDateString('it-IT', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
      return m[4] ? `${day} · ${m[4]}` : day;
    }
    return r.label;
  }
  const d = new Date(r.startedAt);
  return d.toLocaleString('it-IT', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function sectionTitle(text: string): HTMLElement {
  const h = document.createElement('h3');
  h.className = 'section-title';
  h.textContent = text;
  return h;
}

function bboxContains(outer: BBox, inner: BBox): boolean {
  return outer.south <= inner.south && outer.north >= inner.north && outer.west <= inner.west && outer.east >= inner.east;
}

/** Km registrati per la telemetria (l'unità "km" è nell'etichetta sotto il numero). */
function formatKm(m: number): string {
  return (m / 1000).toFixed(m < 10000 ? 2 : 1);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default:  return '&#39;';
    }
  });
}

function escapeAttr(s: string): string {
  return escapeHtml(s);
}
