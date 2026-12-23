import { cellToBoundary, cellToLatLng, getResolution } from 'h3-js';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import {
  decayedWeight,
  displayIntensity,
  dominantBearing,
  intensityReference,
  passesEstimate,
  smoothDisplayCells,
  type DisplayCell,
} from '../core/pheromones';
import { PHEROMONE_H3_RES } from '../core/privacy';
import { haversineM, lerpAngleDeg } from '../core/geo';
import type {
  CommunityPoi,
  LatLng,
  PheromoneCell,
  PlannedRoute,
  PoiDraft,
  TrackPoint,
} from '../core/types';
import { POI_META } from '../core/types';

export type MapMode = 'planning' | 'ride';

/**
 * In sella la bici sta poco sopra il pannello dei comandi (~55% dell'altezza):
 * con la mappa inclinata si vede più strada davanti che dietro.
 */
function rideCameraPadding(): { top: number; bottom: number; left: number; right: number } {
  const h = window.innerHeight;
  return { top: Math.round(h * 0.36), bottom: Math.round(h * 0.26), left: 0, right: 0 };
}

export type MapTheme = 'day' | 'night';
const STYLE_URLS: Record<MapTheme, string> = {
  // Positron: base grigio-pastello senza edifici 3D, così gli unici colori forti sono i feromoni
  day: 'https://tiles.openfreemap.org/styles/positron',
  night: 'https://tiles.openfreemap.org/styles/dark',
};
const DEFAULT_CENTER: [number, number] = [12.482, 41.894]; // Roma

/** Sopra questo zoom si mostrano le celle di dettaglio (res 12), sotto quelle aggregate (res 10). */
/** Sotto questo zoom esagoni aggregati, da qui in su le celle vere: Pianifica si apre a zoom 15 (o 14), con gli esagoni. */
export const FINE_PHEROMONE_MIN_ZOOM = 15.5;

/**
 * Scala colori feromoni: azzurro → giallo → arancio → rosso. Senza verde, così si legge anche con
 * daltonismo rosso-verde: l'azzurro resta di una tinta a sé, e giallo → arancio → rosso diventano
 * via via più scuri.
 */
export const PHEROMONE_COLOR_STOPS: Array<[number, string]> = [
  [0.0, '#38bdf8'],
  [0.15, '#38bdf8'], // un passaggio solo resta azzurro pieno anche negli esagoni
  [0.4, '#eab308'],
  [0.7, '#f97316'],
  [1.0, '#dc2626'],
];
/** Colore delle piste ciclabili ufficiali (OSM): viola, distinto dalla scala feromoni. */
export const CYCLEWAY_COLOR = '#7c3aed';

export interface MapViewport {
  south: number;
  west: number;
  north: number;
  east: number;
  zoom: number;
}

/**
 * Pallino con la punta (goccia) per le celle pedalate in un solo verso: la punta indica il verso.
 * Immagine SDF (campo di distanza) così MapLibre la colora con la stessa scala dei pallini tondi.
 * Il cerchio ha raggio 16 px logici al centro dell'immagine; la punta arriva a 1,6 raggi.
 */
const DROP_RADIUS = 16;
let dropImage: { width: number; height: number; data: Uint8Array } | null = null;

function teardropSdf(): { width: number; height: number; data: Uint8Array } {
  if (dropImage) return dropImage;
  // Distanza dal bordo calcolata sulla forma geometrica esatta (non su un disegno a quadretti):
  // ingrandita anche 9 volte da vicino, il bordo resta liscio.
  const ratio = 4;
  const R = DROP_RADIUS; // in px logici; si lavora in px logici e si campiona a 1/ratio
  const half = 32;
  const tip = 1.6 * R;
  // La goccia è convessa: arco di cerchio + due segmenti tangenti dal vertice T (in alto)
  const a = Math.acos(R / tip); // angolo dal vertice ai punti di tangenza, visto dal centro
  const t1 = { x: R * Math.sin(a), y: -R * Math.cos(a) };
  const t2 = { x: -t1.x, y: t1.y };
  const T = { x: 0, y: -tip };
  const segDist = (px: number, py: number, A: { x: number; y: number }, B: { x: number; y: number }) => {
    const vx = B.x - A.x;
    const vy = B.y - A.y;
    const t = Math.max(0, Math.min(1, ((px - A.x) * vx + (py - A.y) * vy) / (vx * vx + vy * vy)));
    return Math.hypot(px - A.x - t * vx, py - A.y - t * vy);
  };
  // Lato del segmento rispetto al centro (dentro = stesso lato dell'origine)
  const sideIn = (px: number, py: number, A: { x: number; y: number }, B: { x: number; y: number }) =>
    ((B.x - A.x) * (py - A.y) - (B.y - A.y) * (px - A.x)) * ((B.x - A.x) * (0 - A.y) - (B.y - A.y) * (0 - A.x)) >= 0;

  const size = half * 2 * ratio;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) / ratio - half;
      const py = (y + 0.5) / ratio - half;
      const r = Math.hypot(px, py);
      // L'arco è la parte di cerchio sotto i punti di tangenza (angolo dalla verticale in alto > a)
      const fromTop = Math.acos(Math.max(-1, Math.min(1, -py / (r || 1))));
      const arc = fromTop >= a ? Math.abs(r - R) : Infinity;
      const edge = Math.min(arc, segDist(px, py, T, t1), segDist(px, py, T, t2));
      const inTri = sideIn(px, py, T, t1) && sideIn(px, py, T, t2) && py <= t1.y;
      const inside = r <= R || (inTri && py >= T.y);
      const signed = inside ? -edge : edge;
      const v = Math.round(255 - 255 * (signed / 8 + 0.25));
      const o = (y * size + x) * 4;
      data[o] = data[o + 1] = data[o + 2] = 255;
      data[o + 3] = Math.max(0, Math.min(255, v));
    }
  dropImage = { width: size, height: size, data };
  return dropImage;
}

export class BikeMapView {
  private map: maplibregl.Map;
  private mode: MapMode = 'planning';
  private ready = false;
  private currentBearing = 0;
  private bikeMarker: maplibregl.Marker;
  private poiMarkers: maplibregl.Marker[] = [];
  private draftMarkers: maplibregl.Marker[] = [];
  private startMarker: maplibregl.Marker | null = null;
  private endMarker: maplibregl.Marker | null = null;
  private viaMarkers: maplibregl.Marker[] = [];
  /** Ultima posizione su cui si è centrata la camera in Pedala. */
  private lastCamPos: LatLng | null = null;
  private pendingRoute: PlannedRoute | null = null;
  private pendingCells: PheromoneCell[] = [];
  private pendingTrack: TrackPoint[] = [];
  private bikeVisible = false;
  private theme: MapTheme;
  private boundsEmitted = false;

  onMapClick?: (pos: LatLng) => void;
  onBoundsChange?: (viewport: MapViewport) => void;
  onUpvotePoi?: (poiId: string) => void;

  constructor(container: HTMLElement, theme: MapTheme = 'day') {
    this.theme = theme;
    this.map = new maplibregl.Map({
      container,
      style: STYLE_URLS[theme],
      center: DEFAULT_CENTER,
      zoom: 14,
      pitch: 0,
      bearing: 0,
      maxPitch: 68,
      attributionControl: { compact: true },
    });

    // Zoom e bussola solo con mouse (PC): sul telefono si usano le dita
    if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
      this.map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
    }
    // Diagnostica: con ?debug nell'URL la mappa è raggiungibile dalla console come window.__cicloMap
    if (new URLSearchParams(location.search).has('debug')) {
      (window as unknown as { __cicloMap: maplibregl.Map }).__cicloMap = this.map;
    }

    const puck = document.createElement('div');
    puck.className = 'bike-puck';
    puck.innerHTML = `
      <svg viewBox="0 0 48 48" width="44" height="44" aria-hidden="true">
        <circle cx="24" cy="24" r="20" fill="#0f766e" fill-opacity="0.22"/>
        <circle cx="24" cy="24" r="14" fill="#ffffff" stroke="#0f766e" stroke-width="3"/>
        <polygon points="24,11 32,31 24,26 16,31" fill="#0f766e"/>
      </svg>
    `;
    this.bikeMarker = new maplibregl.Marker({
      element: puck,
      rotationAlignment: 'map',
      // Sempre tondo anche con la mappa inclinata (prima appariva schiacciato in un ovale)
      pitchAlignment: 'viewport',
    }).setLngLat(DEFAULT_CENTER);

    // 'style.load' scatta al primo caricamento E a ogni cambio di stile (giorno/notte):
    // i livelli di CicloAnts vanno ricreati e i dati riapplicati ogni volta.
    this.map.on('style.load', () => {
      this.ready = true;
      this.setupLayers();
      this.setPheromones(this.pendingCells);
      this.setRoute(this.pendingRoute);
      this.setRecordedTrack(this.pendingTrack);
      if (!this.boundsEmitted) {
        this.boundsEmitted = true;
        this.emitBounds();
      }
    });

    this.map.on('click', (e) => {
      this.onMapClick?.({ lat: e.lngLat.lat, lng: e.lngLat.lng });
    });

    this.map.on('moveend', () => this.emitBounds());
  }

  /**
   * Dove inserire i nostri livelli: sopra tutte le strade e sotto le etichette, così i nomi delle vie
   * restano leggibili. Non basta "il primo livello di etichette": nello stile scuro i nomi dei corsi
   * d'acqua vengono prima delle strade, e i feromoni finivano coperti dalle carreggiate.
   */
  private firstSymbolLayerId(): string | undefined {
    const layers = this.map.getStyle().layers ?? [];
    let lastRoad = -1;
    layers.forEach((l, i) => {
      const sl = (l as { 'source-layer'?: string })['source-layer'];
      if (l.type !== 'symbol' && (sl === 'transportation' || sl === 'aeroway' || sl === 'building')) lastRoad = i;
    });
    return layers.slice(lastRoad + 1).find((l) => l.type === 'symbol')?.id;
  }

  private setupLayers(): void {
    const beforeId = this.firstSymbolLayerId();
    const colorRamp: maplibregl.ExpressionSpecification = [
      'interpolate',
      ['linear'],
      ['get', 'intensity'],
      ...PHEROMONE_COLOR_STOPS.flat(),
    ] as unknown as maplibregl.ExpressionSpecification;

    // Piste ciclabili ufficiali (OpenStreetMap via OpenMapTiles): highway=cycleway o bicycle=designated.
    // Le corsie dipinte sulla carreggiata (cycleway=lane) non sono incluse nelle tile vettoriali.
    const cyclewayFilter: maplibregl.FilterSpecification = [
      'all',
      ['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false],
      ['any', ['==', ['get', 'subclass'], 'cycleway'], ['==', ['get', 'bicycle'], 'designated']],
    ];
    if (this.map.getSource('openmaptiles')) {
      this.map.addLayer(
        {
          id: 'cycleways-casing',
          type: 'line',
          source: 'openmaptiles',
          'source-layer': 'transportation',
          minzoom: 11,
          filter: cyclewayFilter,
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': '#ffffff',
            'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 11, 1.5, 14, 4, 18, 12],
            'line-opacity': 0.9,
          },
        },
        beforeId
      );
      this.map.addLayer(
        {
          id: 'cycleways',
          type: 'line',
          source: 'openmaptiles',
          'source-layer': 'transportation',
          minzoom: 11,
          filter: cyclewayFilter,
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': CYCLEWAY_COLOR,
            'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 11, 0.8, 14, 2.2, 18, 7],
            'line-opacity': 0.85,
          },
        },
        beforeId
      );
    }

    // Feromoni aggregati (vista da lontano, sotto zoom 15,5, compresa l'apertura di Pianifica): esagoni H3
    // res 10 con bordi netti. Da vicino li sostituiscono le celle vere, così non si confondono con le strade.
    this.map.addSource('pheromones-coarse', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    this.map.addLayer(
      {
        id: 'pheromones-coarse-fill',
        type: 'fill',
        source: 'pheromones-coarse',
        paint: {
          'fill-color': colorRamp,
          // Riempimento leggero e bordo colorato: le strade e i nomi sotto restano leggibili
          'fill-opacity': ['interpolate', ['linear'], ['get', 'intensity'], 0, 0.12, 1, 0.3],
        },
      },
      beforeId
    );
    this.map.addLayer(
      {
        id: 'pheromones-coarse-line',
        type: 'line',
        source: 'pheromones-coarse',
        paint: { 'line-color': colorRamp, 'line-width': 1.6, 'line-opacity': 0.95 },
      },
      beforeId
    );

    // Feromoni di dettaglio: celle res 12 (~11 m) disegnate come dischi sovrapposti, che formano
    // una fila di puntini colorati lungo il passaggio reale dellɜ ciclistɜ (marciapiedi e scorciatoie compresi).
    this.map.addSource('pheromones-fine', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    this.map.addLayer(
      {
        id: 'pheromones-fine-dots',
        type: 'circle',
        source: 'pheromones-fine',
        layout: { 'circle-sort-key': ['get', 'intensity'] },
        paint: {
          'circle-color': colorRamp,
          // Stessa misura delle gocce del verso (raggio ≈ 5 m al suolo da vicino): una fila di puntini
          // distinti lungo il passaggio. Da lontano almeno 2 px, per restare visibili.
          // MapLibre usa tile da 512 px: m/px = 78271 · cos(lat) / 2^zoom (≈ 0.89 m/px a z16, lat 42°).
          'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 12, 1.6, 13, 2, 14, 2.5, 16, 6, 20, 96],
          // Contorni netti (niente sfocatura): si leggono meglio, soprattutto in sella
          'circle-opacity': ['interpolate', ['linear'], ['get', 'intensity'], 0, 0.8, 1, 0.95],
          'circle-blur': 0,
        },
        // Celle a doppio senso o con verso sconosciuto
        filter: ['!', ['has', 'bearing']],
      },
      beforeId
    );
    // Celle pedalate in un solo verso: stesso pallino, con la punta nel verso di percorrenza
    if (!this.map.hasImage('phero-drop')) this.map.addImage('phero-drop', teardropSdf(), { sdf: true, pixelRatio: 4 });
    this.map.addLayer(
      {
        id: 'pheromones-fine-drops',
        type: 'symbol',
        source: 'pheromones-fine',
        filter: ['has', 'bearing'],
        layout: {
          'icon-image': 'phero-drop',
          // Stesso raggio dei pallini tondi (raggio dell'immagine: 16 px = icon-size 1)
          'icon-size': ['interpolate', ['exponential', 2], ['zoom'], 12, 0.1, 13, 0.125, 14, 0.15625, 16, 0.375, 20, 6],
          'icon-rotate': ['get', 'bearing'],
          'icon-rotation-alignment': 'map',
          'icon-pitch-alignment': 'map',
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'symbol-sort-key': ['get', 'intensity'],
        },
        paint: {
          'icon-color': colorRamp,
          'icon-opacity': ['interpolate', ['linear'], ['get', 'intensity'], 0, 0.8, 1, 0.95],
        },
      },
      beforeId
    );

    // Edifici in 3D: solo in sella (Pedala), dove la profondità aiuta a orientarsi;
    // in pianificazione la mappa resta piatta e pulita.
    if (this.map.getSource('openmaptiles')) {
      this.map.addLayer(
        {
          id: 'buildings-3d',
          type: 'fill-extrusion',
          source: 'openmaptiles',
          'source-layer': 'building',
          minzoom: 14,
          filter: ['!', ['has', 'hide_3d']],
          layout: { visibility: this.mode === 'ride' ? 'visible' : 'none' },
          paint: {
            'fill-extrusion-base': ['get', 'render_min_height'],
            'fill-extrusion-height': ['get', 'render_height'],
            'fill-extrusion-color': this.theme === 'night' ? '#273142' : '#dedbd6',
            'fill-extrusion-opacity': this.theme === 'night' ? 0.85 : 0.8,
          },
        },
        beforeId
      );
    }

    this.map.addSource('route', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    this.map.addLayer({
      id: 'route-casing',
      type: 'line',
      source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': 11, 'line-opacity': 0.92 },
    });
    this.map.addLayer({
      id: 'route-line',
      type: 'line',
      source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#0f766e', 'line-width': 6.5, 'line-opacity': 0.98 },
    });

    this.map.addSource('recorded-track', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    this.map.addLayer({
      id: 'recorded-track-line',
      type: 'line',
      source: 'recorded-track',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#f97316', 'line-width': 4, 'line-dasharray': [2, 1.2] },
    });
  }

  private emitBounds(): void {
    this.onBoundsChange?.(this.getViewport());
  }

  getViewport(): MapViewport {
    const b = this.map.getBounds();
    return {
      south: b.getSouth(),
      west: b.getWest(),
      north: b.getNorth(),
      east: b.getEast(),
      zoom: this.map.getZoom(),
    };
  }

  setMode(mode: MapMode, pos?: LatLng, headingDeg?: number): void {
    this.mode = mode;
    this.lastCamPos = null;
    if (this.ready && this.map.getLayer('buildings-3d')) {
      this.map.setLayoutProperty('buildings-3d', 'visibility', mode === 'ride' ? 'visible' : 'none');
    }
    if (mode === 'ride') {
      const targetBearing = headingDeg ?? this.currentBearing;
      this.currentBearing = targetBearing;
      this.map.easeTo({
        center: pos ? [pos.lng, pos.lat] : this.map.getCenter(),
        pitch: 56,
        zoom: 18.3,
        bearing: targetBearing,
        padding: rideCameraPadding(),
        duration: 650,
      });
    } else {
      this.map.easeTo({
        pitch: 0,
        bearing: 0,
        padding: { top: 0, bottom: 0, left: 0, right: 0 },
        duration: 500,
      });
    }
  }

  updateBikePosition(pos: LatLng, headingDeg: number, speedKmh = 0, follow = true): void {
    this.bikeMarker.setLngLat([pos.lng, pos.lat]);
    if (!this.bikeVisible) {
      this.bikeMarker.addTo(this.map);
      this.bikeVisible = true;
    }
    this.bikeMarker.setRotation(headingDeg);

    if (!follow) return;
    if (this.mode === 'ride') {
      // Da fermi (semaforo) il GPS "trema" di qualche metro: non si rianima la mappa per niente
      const last = this.lastCamPos;
      if (
        last &&
        speedKmh < 3 &&
        haversineM(last, pos) < 4 &&
        Math.abs(((headingDeg - this.currentBearing + 540) % 360) - 180) < 10
      ) {
        return;
      }
      this.lastCamPos = pos;
      this.currentBearing = lerpAngleDeg(this.currentBearing, headingDeg, 0.25);
      // Zoom dinamico: più stretto a basse velocità / svolte, leggermente più ampio in velocità
      // (un gradino più vicino del primo tentativo: in sella si vedeva tutto troppo da lontano)
      const dynamicZoom = speedKmh > 25 ? 17.4 : speedKmh > 15 ? 18.0 : 18.5;
      this.map.easeTo({
        center: [pos.lng, pos.lat],
        bearing: this.currentBearing,
        pitch: 56,
        zoom: dynamicZoom,
        padding: rideCameraPadding(),
        duration: 420,
        easing: (t) => t,
      });
    } else {
      this.map.panTo([pos.lng, pos.lat], { duration: 400 });
    }
  }

  /** Cambia stile mappa (diurno/notturno) mantenendo posizione, feromoni, percorso e traccia. */
  setTheme(theme: MapTheme): void {
    if (theme === this.theme) return;
    this.theme = theme;
    this.ready = false;
    this.map.setStyle(STYLE_URLS[theme], { diff: false });
    document.documentElement.classList.toggle('map-night', theme === 'night');
  }

  getTheme(): MapTheme {
    return this.theme;
  }

  getCenter(): LatLng {
    const c = this.map.getCenter();
    return { lat: c.lat, lng: c.lng };
  }

  centerOn(pos: LatLng, zoom = 15.5): void {
    this.map.easeTo({ center: [pos.lng, pos.lat], zoom, duration: 500 });
  }

  /** Mostra le celle feromone: res 12 come puntini di dettaglio, res più bassa come esagoni aggregati. */
  setPheromones(cells: PheromoneCell[]): void {
    this.pendingCells = cells;
    if (!this.ready) return;

    const now = Date.now();
    const weights = cells.map((c) => decayedWeight(c, now));
    // I colori seguono i passaggi stimati, non il peso: negli esagoni il peso somma le celle da 10 m
    const passes = cells.map((c, i) => {
      try {
        return passesEstimate(weights[i], getResolution(c.h3));
      } catch {
        return weights[i];
      }
    });
    const reference = intensityReference(passes);

    const fine: GeoJSON.Feature[] = [];
    const fineRaw: Array<DisplayCell & { props: Record<string, number> }> = [];
    const coarse: GeoJSON.Feature[] = [];
    cells.forEach((cell, i) => {
      try {
        const w = weights[i];
        const intensity = displayIntensity(passes[i], reference);
        const props = { intensity, weight: Math.round(w * 10) / 10, passes: cell.reportsCount };
        if (getResolution(cell.h3) >= PHEROMONE_H3_RES) {
          const [lat, lng] = cellToLatLng(cell.h3);
          const bearing = dominantBearing(cell.dirs);
          fineRaw.push({
            h3: cell.h3,
            lat,
            lng,
            intensity,
            props: bearing === null ? props : { ...props, bearing: Math.round(bearing) },
          });
        } else {
          const ring = cellToBoundary(cell.h3, true); // [lng, lat][]
          ring.push(ring[0]);
          coarse.push({ type: 'Feature', properties: props, geometry: { type: 'Polygon', coordinates: [ring] } });
        }
      } catch {
        // cella non valida: ignorata
      }
    });

    // Disegno ammorbidito: niente zigzag della griglia esagonale né colori a macchie
    const smooth = smoothDisplayCells(fineRaw);
    smooth.forEach((c, i) => {
      fine.push({
        type: 'Feature',
        properties: { ...fineRaw[i].props, intensity: c.intensity },
        geometry: { type: 'Point', coordinates: [c.lng, c.lat] },
      });
    });

    (this.map.getSource('pheromones-fine') as maplibregl.GeoJSONSource | undefined)?.setData({
      type: 'FeatureCollection',
      features: fine,
    });
    (this.map.getSource('pheromones-coarse') as maplibregl.GeoJSONSource | undefined)?.setData({
      type: 'FeatureCollection',
      features: coarse,
    });
  }

  setRoute(route: PlannedRoute | null): void {
    this.pendingRoute = route;
    if (!this.ready) return;

    const src = this.map.getSource('route') as maplibregl.GeoJSONSource | undefined;
    if (!route || route.coordinates.length < 2) {
      src?.setData({ type: 'FeatureCollection', features: [] });
      return;
    }

    src?.setData({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {},
          geometry: {
            type: 'LineString',
            coordinates: route.coordinates.map((c) => [c.lng, c.lat]),
          },
        },
      ],
    });
  }

  fitRoute(route: PlannedRoute): void {
    this.fitPoints(route.coordinates);
  }

  /** Disegna la traccia in registrazione; ogni pausa apre un tratto separato. */
  setRecordedTrack(points: TrackPoint[]): void {
    this.pendingTrack = points;
    if (!this.ready) return;
    const src = this.map.getSource('recorded-track') as maplibregl.GeoJSONSource | undefined;
    const lines: number[][][] = [];
    for (const p of points) {
      if (lines.length === 0 || p.segmentStart) lines.push([]);
      lines[lines.length - 1].push([p.lng, p.lat]);
    }
    const valid = lines.filter((l) => l.length >= 2);
    src?.setData({
      type: 'FeatureCollection',
      features: valid.length
        ? [{ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: valid } }]
        : [],
    });
  }

  fitPoints(points: LatLng[]): void {
    if (points.length < 2) return;
    const bounds = new maplibregl.LngLatBounds();
    for (const c of points) bounds.extend([c.lng, c.lat]);
    this.map.fitBounds(bounds, { padding: 72, pitch: 0, bearing: 0, duration: 600 });
  }

  setPlanEndpoints(start: LatLng | null, end: LatLng | null, vias: Array<LatLng | null> = []): void {
    this.startMarker?.remove();
    this.endMarker?.remove();
    this.startMarker = null;
    this.endMarker = null;
    for (const m of this.viaMarkers) m.remove();
    this.viaMarkers = [];
    vias.forEach((v, i) => {
      if (!v) return;
      const el = document.createElement('div');
      el.className = 'endpoint-pin endpoint-via';
      el.textContent = String(i + 1);
      this.viaMarkers.push(new maplibregl.Marker({ element: el }).setLngLat([v.lng, v.lat]).addTo(this.map));
    });

    if (start) {
      const el = document.createElement('div');
      el.className = 'endpoint-pin endpoint-start';
      el.textContent = 'A';
      this.startMarker = new maplibregl.Marker({ element: el })
        .setLngLat([start.lng, start.lat])
        .addTo(this.map);
    }
    if (end) {
      const el = document.createElement('div');
      el.className = 'endpoint-pin endpoint-end';
      el.textContent = 'B';
      this.endMarker = new maplibregl.Marker({ element: el })
        .setLngLat([end.lng, end.lat])
        .addTo(this.map);
    }
  }

  setCommunityPois(pois: CommunityPoi[]): void {
    for (const m of this.poiMarkers) m.remove();
    this.poiMarkers = pois.map((poi) => {
      const meta = POI_META[poi.category] || POI_META.other;
      const el = document.createElement('div');
      el.className = 'poi-pin';
      el.style.borderColor = meta.color;
      el.textContent = meta.icon;
      const popupEl = document.createElement('div');
      popupEl.className = 'poi-popup';
      popupEl.innerHTML =
        `<strong>${meta.icon} ${meta.label}</strong><br/>${escapeHtml(poi.description)}<br/><small>di ${escapeHtml(poi.authorAlias)} · ▲ ${poi.upvotes}</small>`;
      if (this.onUpvotePoi) {
        const btn = document.createElement('button');
        btn.className = 'poi-upvote-btn';
        btn.type = 'button';
        btn.textContent = '👍 Utile';
        btn.addEventListener('click', () => this.onUpvotePoi?.(poi.id));
        popupEl.appendChild(document.createElement('br'));
        popupEl.appendChild(btn);
      }
      const popup = new maplibregl.Popup({ offset: 18 }).setDOMContent(popupEl);
      return new maplibregl.Marker({ element: el })
        .setLngLat([poi.lng, poi.lat])
        .setPopup(popup)
        .addTo(this.map);
    });
  }

  setDraftPois(drafts: PoiDraft[]): void {
    for (const m of this.draftMarkers) m.remove();
    this.draftMarkers = drafts
      .filter((d) => d.status === 'draft')
      .map((draft) => {
        const meta = POI_META[draft.category] || POI_META.other;
        const el = document.createElement('div');
        el.className = 'poi-pin poi-pin-draft';
        el.textContent = meta.icon;
        el.title = 'Bozza POI da completare';
        return new maplibregl.Marker({ element: el })
          .setLngLat([draft.lng, draft.lat])
          .addTo(this.map);
      });
  }

  resize(): void {
    this.map.resize();
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default:  return '&#39;';
    }
  });
}
