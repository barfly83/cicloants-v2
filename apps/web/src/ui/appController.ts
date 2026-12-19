import { encodePlusCode, formatDistance, formatDuration } from '../core/geo';
import { downloadTextFile, parseGpxTrack, routeToGpx } from '../core/gpx';
import { rankRoutes } from '../core/pheromones';
import { trackToAnonymizedCells } from '../core/privacy';
import type {
  AnonIdentity,
  AppSettings,
  CommunityPoi,
  LatLng,
  PheromoneCell,
  PlannedRoute,
  PoiCategory,
  PoiDraft,
  RouteStep,
} from '../core/types';
import { POI_META } from '../core/types';
import { BikeMapView } from '../nav/mapView';
import { RideNavigator } from '../nav/navigator';
import {
  exportRecoveryCode,
  generateIdentity,
  importRecoveryCode,
  loadOrCreateIdentity,
} from '../services/identity';
import { FALLBACK_STATIONS, RadioEngine } from '../services/radio';
import { buildDemoRoute, planBikeRoutes, searchPlace } from '../services/routing';
import { createSyncAdapter, type SyncAdapter } from '../services/syncAdapter';
import { localStore } from '../storage/db';

type Tab = 'plan' | 'ride' | 'drafts' | 'profile';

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
  private selectedRoute: PlannedRoute | null = null;
  private pheromoneCells: PheromoneCell[] = [];
  private communityPois: CommunityPoi[] = [];
  private drafts: PoiDraft[] = [];

  private sosHoldTimer: number | null = null;
  private sirenCtx: AudioContext | null = null;
  private sirenOsc: OscillatorNode | null = null;
  private toastTimer: number | null = null;
  private pickingEndpoint: 'start' | 'end' = 'start';
  private repositioningDraftId: string | null = null;
  private boundsTimer: number | null = null;

  async init(): Promise<void> {
    this.settings = await localStore.getSettings();
    this.identity = await loadOrCreateIdentity();
    this.sync = createSyncAdapter(this.settings.apiBaseUrl, async () => this.identity);
    this.pheromoneCells = await localStore.getPheromoneCells();
    this.drafts = await localStore.getAllPoiDrafts();

    this.radio.setVolume(this.settings.radioVolume);
    this.navigator.setVoiceEnabled(this.settings.voiceEnabled);

    const mapEl = document.getElementById('map')!;
    this.mapView = new BikeMapView(mapEl);
    this.mapView.setPheromones(this.pheromoneCells);
    this.mapView.setDraftPois(this.drafts);

    this.bindEvents();
    this.updateSyncBadge();
    this.updateDraftsBadge();
    this.renderRadioStations(FALLBACK_STATIONS);
    this.openSheet('plan');

    // Sincronizzazione silenziosa all'avvio se il backend Cloudflare è configurato
    if (this.sync.mode === 'remote') {
      void this.refreshRemoteData();
    }
  }

  private bindEvents(): void {
    // Tabs
    document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.tab as Tab;
        if (tab === 'ride') {
          this.enterRideMode(false);
        } else {
          this.openSheet(tab);
        }
      });
    });

    document.getElementById('btn-close-sheet')!.addEventListener('click', () => {
      document.getElementById('sheet')!.classList.add('hidden');
    });

    document.getElementById('btn-locate')!.addEventListener('click', () => this.locateOnce());
    document.getElementById('btn-stop-ride')!.addEventListener('click', () => void this.exitRideMode(true));

    // Map clicks in planning mode set A -> B, or reposition a draft POI pin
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
            this.openSheet('drafts');
          });
        }
        return;
      }
      if (this.activeTab === 'plan') {
        if (this.pickingEndpoint === 'start') {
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
        this.mapView.setPlanEndpoints(this.startPoint, this.endPoint);
        this.renderSheetContent();
      }
    };

    this.mapView.onUpvotePoi = (poiId) => {
      void this.handleUpvotePoi(poiId);
    };

    this.mapView.onBoundsChange = (bbox) => {
      if (this.sync.mode !== 'remote' || this.inRideMode) return;
      if (this.boundsTimer) window.clearTimeout(this.boundsTimer);
      this.boundsTimer = window.setTimeout(() => {
        void this.sync
          .fetchPois(bbox)
          .then((pois) => {
            this.communityPois = pois;
            this.mapView.setCommunityPois(pois);
          })
          .catch(() => {});
      }, 700);
    };

    // Navigator callbacks
    this.navigator.onUpdate = (t) => {
      this.mapView.updateBikePosition(t.position, t.headingDeg, t.speedKmh, this.inRideMode);
      this.mapView.setRecordedTrack(t.trackPoints);

      document.getElementById('tel-speed')!.textContent = String(Math.round(t.speedKmh));
      document.getElementById('tel-dist')!.textContent = t.distRemainingM ? formatDistance(t.distRemainingM) : '—';
      document.getElementById('tel-eta')!.textContent = t.timeRemainingSec ? formatDuration(t.timeRemainingSec) : '—';
      document.getElementById('tel-mode')!.textContent = t.simulated ? 'DEMO' : 'GPS';

      document.getElementById('offroute-pill')!.classList.toggle('hidden', !t.offRoute);

      if (t.nextStep) {
        document.getElementById('nav-arrow')!.textContent = ARROW_BY_MANEUVER[t.nextStep.maneuverType] || '↑';
        document.getElementById('nav-turn-dist')!.textContent = formatDistance(t.distToTurnM);
        document.getElementById('nav-instruction')!.textContent = t.nextStep.instruction;
      }
    };

    this.navigator.onSpeak = () => {
      // Abbassa temporaneamente la radio mentre parla il navigatore
      this.radio.duck(3200);
    };

    this.navigator.onArrive = (track) => {
      this.toast('Arrivato a destinazione! 🎉');
      void this.depositTrackPheromones(track);
    };

    this.navigator.onError = (msg) => this.toast(msg);

    this.navigator.onOffRouteReroute = (from, destination) => {
      void this.handleAutoReroute(from, destination);
    };

    // Quick POI (1 tap + optional quick category chip)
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

    // Radio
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
    this.radio.onStateChange = (state, station, err) => {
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

    // SOS long-press (1.5s) to prevent accidental taps on bumps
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
      }
    };
    sosBtn.addEventListener('pointerdown', startHold);
    sosBtn.addEventListener('pointerup', cancelHold);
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
      btn.innerHTML = `${escapeHtml(s.name)} <small>${escapeHtml(s.country)} · ${s.bitrate || '?'} kbps</small>`;
      btn.addEventListener('click', () => this.radio.selectAndPlay(s.uuid));
      box.appendChild(btn);
    }
  }

  private openSheet(tab: Tab): void {
    this.activeTab = tab;
    document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    const titles: Record<Tab, string> = {
      plan: 'Pianifica percorso',
      ride: 'Pedala',
      drafts: 'Bozze POI da completare',
      profile: 'Identità anonima & Impostazioni',
    };
    document.getElementById('sheet-title')!.textContent = titles[tab];
    document.getElementById('sheet')!.classList.remove('hidden');
    this.renderSheetContent();
  }

  private renderSheetContent(): void {
    const body = document.getElementById('sheet-body')!;
    if (this.activeTab === 'plan') this.renderPlanSheet(body);
    else if (this.activeTab === 'drafts') this.renderDraftsSheet(body);
    else if (this.activeTab === 'profile') this.renderProfileSheet(body);
  }

  private renderPlanSheet(body: HTMLElement): void {
    body.innerHTML = `
      <div class="field">
        <span>Partenza (A)</span>
        <div class="search-row">
          <input id="inp-start" type="text" placeholder="Cerca indirizzo o tocca mappa" value="${escapeAttr(this.startLabel)}" />
          <button id="btn-search-start" class="btn-secondary">Cerca</button>
        </div>
        <div id="sug-start" class="suggest-list hidden"></div>
      </div>
      <div class="field">
        <span>Destinazione (B)</span>
        <div class="search-row">
          <input id="inp-end" type="text" placeholder="Cerca indirizzo o tocca mappa" value="${escapeAttr(this.endLabel)}" />
          <button id="btn-search-end" class="btn-secondary">Cerca</button>
        </div>
        <div id="sug-end" class="suggest-list hidden"></div>
      </div>
      <label class="field-inline">
        <span>Peso feromoni α</span>
        <input id="inp-alpha" type="range" min="0" max="1" step="0.05" value="${this.settings.alpha}" />
        <strong id="alpha-val">${Math.round(this.settings.alpha * 100)}%</strong>
      </label>
      <div class="btn-row">
        <button id="btn-calc-route" class="btn-primary">Calcola percorso</button>
        <button id="btn-demo-ride" class="btn-secondary">Simula giro (3D)</button>
      </div>
      <div id="routes-list"></div>
      <p class="hint">Tocca la mappa per impostare A → B. La modalità <strong>Simula giro (3D)</strong> fa provare subito la vista centrata sulla bici dalla scrivania.</p>
    `;

    const bindGeocode = (which: 'start' | 'end') => {
      const inp = document.getElementById(`inp-${which}`) as HTMLInputElement;
      const sug = document.getElementById(`sug-${which}`)!;
      document.getElementById(`btn-search-${which}`)!.addEventListener('click', async () => {
        try {
          const results = await searchPlace(inp.value, this.navigator.getLastPosition());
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
              if (which === 'start') {
                this.startPoint = { lat: r.lat, lng: r.lng };
                this.startLabel = r.label;
              } else {
                this.endPoint = { lat: r.lat, lng: r.lng };
                this.endLabel = r.label;
              }
              inp.value = r.label;
              sug.classList.add('hidden');
              this.mapView.setPlanEndpoints(this.startPoint, this.endPoint);
              this.mapView.centerOn({ lat: r.lat, lng: r.lng }, 15);
            });
            sug.appendChild(btn);
          }
          sug.classList.remove('hidden');
        } catch (err) {
          this.toast(err instanceof Error ? err.message : 'Errore geocoding');
        }
      });
    };
    bindGeocode('start');
    bindGeocode('end');

    document.getElementById('inp-alpha')!.addEventListener('input', (e) => {
      const v = Number((e.target as HTMLInputElement).value);
      this.settings.alpha = v;
      document.getElementById('alpha-val')!.textContent = `${Math.round(v * 100)}%`;
      void localStore.saveSettings(this.settings);
      if (this.routes.length > 0) {
        this.routes = rankRoutes(this.routes, this.pheromoneCells, v);
        this.selectedRoute = this.routes[0];
        this.mapView.setRoute(this.selectedRoute);
        this.renderRoutesList();
      }
    });

    document.getElementById('btn-calc-route')!.addEventListener('click', () => void this.calculateRoutes());
    document.getElementById('btn-demo-ride')!.addEventListener('click', () => {
      const demo = buildDemoRoute();
      this.routes = [demo];
      this.selectedRoute = demo;
      this.mapView.setRoute(demo);
      this.enterRideMode(true);
    });

    this.renderRoutesList();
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
        <div class="btn-row">
          <button class="btn-secondary" data-select="${r.id}">Vedi</button>
          <button class="btn-secondary" data-gpx="${r.id}">GPX</button>
          <button class="btn-primary" data-go="${r.id}">Naviga 3D</button>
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
        downloadTextFile(`cicloants-${slug}.gpx`, routeToGpx(r));
        this.toast('Percorso esportato in GPX.');
      });
      card.querySelector('[data-go]')!.addEventListener('click', () => {
        this.selectedRoute = r;
        this.mapView.setRoute(r);
        this.enterRideMode(r.source === 'demo');
      });
      box.appendChild(card);
    }
  }

  private async calculateRoutes(): Promise<void> {
    if (!this.startPoint || !this.endPoint) {
      this.toast('Imposta prima Partenza (A) e Destinazione (B).');
      return;
    }
    this.toast('Calcolo percorsi ciclabili con BRouter...');
    try {
      this.routes = await planBikeRoutes(
        this.startPoint,
        this.endPoint,
        this.pheromoneCells,
        this.settings.alpha
      );
      this.selectedRoute = this.routes[0];
      this.mapView.setRoute(this.selectedRoute);
      this.mapView.fitRoute(this.selectedRoute);
      this.renderRoutesList();
    } catch (err) {
      this.toast(err instanceof Error ? err.message : 'Errore nel calcolo del percorso');
    }
  }

  private renderDraftsSheet(body: HTMLElement): void {
    const draftsOnly = this.drafts.filter((d) => d.status === 'draft');
    if (draftsOnly.length === 0) {
      body.innerHTML = `
        <p class="hint">Nessuna bozza in attesa. Durante la modalità <strong>Pedala</strong>, tocca il pulsante grande <strong>+ POI</strong> per salvare al volo un punto notevole e completarlo qui quando scendi dalla bici.</p>
      `;
      return;
    }

    body.innerHTML = '';
    for (const d of draftsOnly) {
      const card = document.createElement('div');
      card.className = 'card';
      const opts = (Object.keys(POI_META) as PoiCategory[])
        .map(
          (k) =>
            `<option value="${k}" ${k === d.category ? 'selected' : ''}>${POI_META[k].icon} ${POI_META[k].label}</option>`
        )
        .join('');
      card.innerHTML = `
        <div class="hint">${new Date(d.createdAt).toLocaleString('it-IT')} · ${d.lat.toFixed(5)}, ${d.lng.toFixed(5)}</div>
        <select data-cat="${d.id}">${opts}</select>
        <textarea rows="2" placeholder="Descrizione (es. fontanella acqua fresca, rampa comoda, buca pericolosa...)" data-note="${d.id}">${escapeHtml(d.note)}</textarea>
        <div class="btn-row">
          <button class="btn-secondary" data-move="${d.id}">Sposta pin</button>
          <button class="btn-secondary" data-save="${d.id}">Salva bozza</button>
          <button class="btn-primary" data-pub="${d.id}">Pubblica</button>
          <button class="btn-danger" data-del="${d.id}">Elimina</button>
        </div>
      `;
      const catSel = card.querySelector(`[data-cat="${d.id}"]`) as HTMLSelectElement;
      const noteInp = card.querySelector(`[data-note="${d.id}"]`) as HTMLTextAreaElement;

      card.querySelector(`[data-move="${d.id}"]`)!.addEventListener('click', () => {
        this.repositioningDraftId = d.id;
        document.getElementById('sheet')!.classList.add('hidden');
        this.mapView.centerOn({ lat: d.lat, lng: d.lng }, 17.5);
        this.toast('Tocca la mappa nel punto esatto del POI.');
      });

      card.querySelector(`[data-save="${d.id}"]`)!.addEventListener('click', async () => {
        d.category = catSel.value as PoiCategory;
        d.note = noteInp.value.trim();
        d.updatedAt = Date.now();
        await localStore.savePoiDraft(d);
        this.mapView.setDraftPois(this.drafts);
        this.toast('Bozza aggiornata');
      });

      card.querySelector(`[data-pub="${d.id}"]`)!.addEventListener('click', async () => {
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
          this.updateDraftsBadge();
          this.renderSheetContent();
          this.toast(
            this.sync.mode === 'remote'
              ? 'POI pubblicato sulla mappa condivisa!'
              : 'Salvato localmente (configura API Cloudflare nel Profilo per condividerlo).'
          );
        } catch (err) {
          this.toast(err instanceof Error ? err.message : 'Errore pubblicazione POI');
        }
      });

      card.querySelector(`[data-del="${d.id}"]`)!.addEventListener('click', async () => {
        await localStore.deletePoiDraft(d.id);
        this.drafts = this.drafts.filter((x) => x.id !== d.id);
        this.mapView.setDraftPois(this.drafts);
        this.updateDraftsBadge();
        this.renderSheetContent();
      });

      body.appendChild(card);
    }
  }

  private renderProfileSheet(body: HTMLElement): void {
    body.innerHTML = `
      <div class="card">
        <strong>Identità anonima (zero dati personali)</strong>
        <div class="hint">Pseudonimo: <strong>${escapeHtml(this.identity.alias)}</strong></div>
        <div class="hint">Impronta pubblica: <code>${this.identity.publicKeyHash.slice(0, 20)}…</code></div>
        <p class="hint">Nessuna email, nessuna password, nessun dato personale inviato al server. La chiave privata ECDSA P-256 resta solo su questo dispositivo.</p>
        <div class="btn-row">
          <button id="btn-copy-recovery" class="btn-secondary">Copia codice recupero</button>
          <button id="btn-new-identity" class="btn-danger">Nuova identità</button>
        </div>
        <div class="search-row">
          <input id="inp-import-code" type="text" placeholder="Importa codice CA2-..." />
          <button id="btn-import-code" class="btn-secondary">Importa</button>
        </div>
      </div>

      <div class="card">
        <strong>Privacy tracce & Backend</strong>
        <label class="field">
          <span>Troncamento inizio/fine traccia (metri): <strong id="trim-val">${this.settings.endpointTrimMeters} m</strong></span>
          <input id="inp-trim" type="range" min="100" max="800" step="50" value="${this.settings.endpointTrimMeters}" />
        </label>
        <label class="field">
          <span>URL API Cloudflare Worker (vuoto = modalità locale)</span>
          <input id="inp-api" type="url" placeholder="https://cicloants-api.tuodominio.workers.dev" value="${escapeAttr(this.settings.apiBaseUrl)}" />
        </label>
        <label class="field-inline">
          <input id="inp-voice" type="checkbox" ${this.settings.voiceEnabled ? 'checked' : ''} style="width:auto" />
          <span>Guida vocale di svolta (con audio ducking radio)</span>
        </label>
      </div>

      <div class="card">
        <strong>Contatto SOS (salvato solo in locale)</strong>
        <label class="field">
          <span>Nome</span>
          <input id="inp-sos-name" type="text" value="${escapeAttr(this.settings.emergencyLabel)}" />
        </label>
        <label class="field">
          <span>Telefono per SMS posizione</span>
          <input id="inp-sos-phone" type="tel" placeholder="+39 333 1234567" value="${escapeAttr(this.settings.emergencyPhone)}" />
        </label>
        <button id="btn-save-settings" class="btn-primary">Salva impostazioni</button>
      </div>

      <div class="card">
        <strong>Dati locali, GPX & Test heatmap</strong>
        <div class="hint">Celle feromone salvate: <strong>${this.pheromoneCells.length}</strong> · Bozze locali: <strong>${this.drafts.filter((d) => d.status === 'draft').length}</strong></div>
        <label class="field">
          <span>Importa traccia GPX (deposita feromoni anonimi tagliando inizio/fine)</span>
          <input id="inp-gpx-file" type="file" accept=".gpx,application/gpx+xml,text/xml" />
        </label>
        <div class="btn-row">
          <button id="btn-seed-demo" class="btn-secondary">Popola demo Roma</button>
          <button id="btn-clear-phero" class="btn-danger">Svuota celle locali</button>
        </div>
      </div>
    `;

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
      if (!confirm('Generare una nuova identità anonima? Salva prima il codice di recupero se vuoi mantenere la vecchia.')) return;
      this.identity = await generateIdentity();
      this.sync = createSyncAdapter(this.settings.apiBaseUrl, async () => this.identity);
      this.renderSheetContent();
      this.toast(`Nuova identità creata: ${this.identity.alias}`);
    });

    document.getElementById('btn-import-code')!.addEventListener('click', async () => {
      const code = (document.getElementById('inp-import-code') as HTMLInputElement).value;
      try {
        this.identity = await importRecoveryCode(code);
        this.sync = createSyncAdapter(this.settings.apiBaseUrl, async () => this.identity);
        this.renderSheetContent();
        this.toast(`Identità ripristinata: ${this.identity.alias}`);
      } catch (err) {
        this.toast(err instanceof Error ? err.message : 'Codice non valido');
      }
    });

    document.getElementById('inp-trim')!.addEventListener('input', (e) => {
      document.getElementById('trim-val')!.textContent = `${(e.target as HTMLInputElement).value} m`;
    });

    document.getElementById('btn-save-settings')!.addEventListener('click', async () => {
      this.settings.endpointTrimMeters = Number((document.getElementById('inp-trim') as HTMLInputElement).value);
      this.settings.apiBaseUrl = (document.getElementById('inp-api') as HTMLInputElement).value.trim();
      this.settings.voiceEnabled = (document.getElementById('inp-voice') as HTMLInputElement).checked;
      this.settings.emergencyLabel = (document.getElementById('inp-sos-name') as HTMLInputElement).value.trim();
      this.settings.emergencyPhone = (document.getElementById('inp-sos-phone') as HTMLInputElement).value.trim();

      await localStore.saveSettings(this.settings);
      this.navigator.setVoiceEnabled(this.settings.voiceEnabled);
      this.sync = createSyncAdapter(this.settings.apiBaseUrl, async () => this.identity);
      this.updateSyncBadge();
      this.toast('Impostazioni salvate');
      if (this.sync.mode === 'remote') {
        void this.refreshRemoteData();
      }
    });

    document.getElementById('inp-gpx-file')!.addEventListener('change', async (e) => {
      const input = e.target as HTMLInputElement;
      const file = input.files?.[0];
      if (!file) return;
      try {
        const xml = await file.text();
        const pts = parseGpxTrack(xml);
        if (pts.length < 3) {
          this.toast('File GPX non valido o con troppi pochi punti.');
          return;
        }
        await this.depositTrackPheromones(pts);
        this.renderSheetContent();
      } catch (err) {
        this.toast(err instanceof Error ? err.message : 'Errore lettura GPX');
      } finally {
        input.value = '';
      }
    });

    document.getElementById('btn-seed-demo')!.addEventListener('click', async () => {
      const demo = buildDemoRoute();
      // Passa trimMeters=0 solo per il seed demo così la heatmap appare subito lungo tutto il percorso
      const cells = trackToAnonymizedCells(demo.coordinates, 0);
      await localStore.depositLocalCells(cells, 2.5);
      this.pheromoneCells = await localStore.getPheromoneCells();
      this.mapView.setPheromones(this.pheromoneCells);
      this.mapView.fitRoute(demo);
      this.renderSheetContent();
      this.toast(`Caricate ${cells.length} celle demo su Roma (solo locali).`);
    });

    document.getElementById('btn-clear-phero')!.addEventListener('click', async () => {
      if (!confirm('Svuotare tutte le celle feromone locali sul dispositivo?')) return;
      await localStore.clearPheromoneCells();
      this.pheromoneCells = [];
      this.mapView.setPheromones([]);
      this.renderSheetContent();
      this.toast('Celle feromone locali rimosse.');
    });
  }

  private enterRideMode(simulate: boolean): void {
    this.inRideMode = true;
    document.getElementById('app')!.classList.add('in-ride');
    document.getElementById('sheet')!.classList.add('hidden');
    document.getElementById('tab-bar')!.classList.add('hidden');
    document.getElementById('top-bar')!.classList.add('hidden');
    document.getElementById('nav-banner')!.classList.remove('hidden');
    document.getElementById('ride-controls')!.classList.remove('hidden');

    const route = this.selectedRoute;
    const startPos = simulate && route ? route.coordinates[0] : this.navigator.getLastPosition();
    this.mapView.setMode('ride', startPos, this.navigator.getLastHeading());

    if (simulate && route) {
      void this.navigator.startSimulation(route);
      this.toast('Simulazione 3D attiva (Colosseo → Trastevere)');
    } else {
      void this.navigator.startGps(route);
      this.toast('Modalità manubrio attiva — schermo mantenuto acceso');
    }
  }

  private async exitRideMode(saveTrack: boolean): Promise<void> {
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
    this.mapView.setMode('planning');

    if (saveTrack && track.length >= 4) {
      await this.depositTrackPheromones(track);
    }
    this.openSheet('plan');
  }

  private async depositTrackPheromones(track: LatLng[]): Promise<void> {
    const cells = trackToAnonymizedCells(track, this.settings.endpointTrimMeters);
    if (cells.length === 0) {
      this.toast(`Traccia troppo breve dopo il taglio privacy (${this.settings.endpointTrimMeters} m inizio/fine).`);
      return;
    }
    try {
      const res = await this.sync.submitPheromoneCells(cells, 1);
      this.pheromoneCells = await localStore.getPheromoneCells();
      this.mapView.setPheromones(this.pheromoneCells);
      this.toast(`Depositate ${res.accepted} celle feromone anonime (inizio/fine tagliati).`);
    } catch (err) {
      // Salvataggio comunque garantito in locale
      await localStore.depositLocalCells(cells, 1);
      this.pheromoneCells = await localStore.getPheromoneCells();
      this.mapView.setPheromones(this.pheromoneCells);
      this.toast(err instanceof Error ? `Salvato in locale (${err.message})` : 'Feromoni salvati in locale');
    }
  }

  private async dropQuickPoi(category: PoiCategory): Promise<void> {
    const pos = this.navigator.getLastPosition();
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
    this.updateDraftsBadge();

    navigator.vibrate?.([80, 40, 80]);
    this.playShortBeep(880, 120);
    this.toast(`${POI_META[category].icon} Bozza salvata! Completala in "Bozze" quando scendi.`);
  }

  private openSosModal(): void {
    const pos = this.navigator.getLastPosition();
    const plusCode = encodePlusCode(pos.lat, pos.lng);
    document.getElementById('sos-pluscode')!.textContent = plusCode;
    document.getElementById('sos-latlng')!.textContent = `${pos.lat.toFixed(6)}, ${pos.lng.toFixed(6)}`;

    const msg = `SOS CicloAnts! Ho bisogno di aiuto. Posizione: ${pos.lat.toFixed(6)}, ${pos.lng.toFixed(6)} (Plus Code: ${plusCode}) https://www.openstreetmap.org/?mlat=${pos.lat.toFixed(6)}&mlon=${pos.lng.toFixed(6)}#map=17/${pos.lat.toFixed(6)}/${pos.lng.toFixed(6)}`;
    const phone = this.settings.emergencyPhone.replace(/\s+/g, '');
    const smsHref = phone
      ? `sms:${encodeURIComponent(phone)}?body=${encodeURIComponent(msg)}`
      : `sms:?body=${encodeURIComponent(msg)}`;
    (document.getElementById('sos-sms-link') as HTMLAnchorElement).href = smsHref;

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
      // Alternanza tipo fischietto di emergenza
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

  private locateOnce(): void {
    if (!('geolocation' in navigator)) {
      this.toast('Geolocalizzazione non disponibile');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const ll = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        this.mapView.updateBikePosition(ll, pos.coords.heading || 0, 0, false);
        this.mapView.centerOn(ll, 16);
      },
      (err) => this.toast(`GPS: ${err.message}`),
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }

  private async handleAutoReroute(from: LatLng, destination: LatLng): Promise<void> {
    this.toast('Fuori percorso: ricalcolo con BRouter...');
    try {
      const rerouted = await planBikeRoutes(
        from,
        destination,
        this.pheromoneCells,
        this.settings.alpha
      );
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
      this.toast('Upvote attivo quando il backend Cloudflare è collegato.');
      return;
    }
    try {
      const res = await this.sync.upvotePoi(poiId);
      const poi = this.communityPois.find((p) => p.id === poiId);
      if (poi) poi.upvotes = res.upvotes;
      this.mapView.setCommunityPois(this.communityPois);
      this.toast(res.voted ? 'Grazie! Voto registrato.' : 'Hai già votato questo punto.');
    } catch (err) {
      this.toast(err instanceof Error ? err.message : 'Errore upvote');
    }
  }

  private async refreshRemoteData(): Promise<void> {
    try {
      const [cells, pois] = await Promise.all([
        this.sync.fetchPheromones(),
        this.sync.fetchPois(),
      ]);
      this.pheromoneCells = cells;
      this.communityPois = pois;
      this.mapView.setPheromones(cells);
      this.mapView.setCommunityPois(pois);
    } catch (err) {
      console.warn('Sync remota non riuscita, uso cache locale:', err);
    }
  }

  private updateSyncBadge(): void {
    const el = document.getElementById('sync-badge')!;
    if (this.sync.mode === 'remote') {
      el.textContent = 'Cloud D1';
      el.className = 'badge badge-remote';
    } else {
      el.textContent = 'Locale';
      el.className = 'badge badge-local';
    }
  }

  private updateDraftsBadge(): void {
    const count = this.drafts.filter((d) => d.status === 'draft').length;
    const badge = document.getElementById('drafts-badge')!;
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
