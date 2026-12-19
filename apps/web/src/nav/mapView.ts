import { cellToBoundary } from 'h3-js';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { decayedWeight } from '../core/pheromones';
import { lerpAngleDeg } from '../core/geo';
import type {
  CommunityPoi,
  LatLng,
  PheromoneCell,
  PlannedRoute,
  PoiDraft,
} from '../core/types';
import { POI_META } from '../core/types';

export type MapMode = 'planning' | 'ride';

const OPENFREEMAP_STYLE = 'https://tiles.openfreemap.org/styles/liberty';
const DEFAULT_CENTER: [number, number] = [12.482, 41.894]; // Roma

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
  private pendingRoute: PlannedRoute | null = null;
  private pendingCells: PheromoneCell[] = [];
  private pendingTrack: LatLng[] = [];

  onMapClick?: (pos: LatLng) => void;
  onBoundsChange?: (bbox: { south: number; west: number; north: number; east: number }) => void;
  onUpvotePoi?: (poiId: string) => void;

  constructor(container: HTMLElement) {
    this.map = new maplibregl.Map({
      container,
      style: OPENFREEMAP_STYLE,
      center: DEFAULT_CENTER,
      zoom: 14,
      pitch: 0,
      bearing: 0,
      maxPitch: 68,
      attributionControl: { compact: true },
    });

    this.map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');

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
      pitchAlignment: 'map',
    })
      .setLngLat(DEFAULT_CENTER)
      .addTo(this.map);

    this.map.on('load', () => {
      this.ready = true;
      this.setupLayers();
      if (this.pendingCells.length) this.setPheromones(this.pendingCells);
      if (this.pendingRoute) this.setRoute(this.pendingRoute);
      if (this.pendingTrack.length) this.setRecordedTrack(this.pendingTrack);
      this.emitBounds();
    });

    this.map.on('click', (e) => {
      this.onMapClick?.({ lat: e.lngLat.lat, lng: e.lngLat.lng });
    });

    this.map.on('moveend', () => this.emitBounds());
  }

  private setupLayers(): void {
    this.map.addSource('pheromones', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    this.map.addLayer({
      id: 'pheromones-fill',
      type: 'fill',
      source: 'pheromones',
      paint: {
        'fill-color': [
          'interpolate',
          ['linear'],
          ['get', 'intensity'],
          0.0, '#38bdf8',
          0.35, '#10b981',
          0.7, '#f59e0b',
          1.0, '#ef4444',
        ],
        'fill-opacity': [
          'interpolate',
          ['linear'],
          ['get', 'intensity'],
          0.0, 0.2,
          1.0, 0.52,
        ],
      },
    });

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
    const b = this.map.getBounds();
    this.onBoundsChange?.({
      south: b.getSouth(),
      west: b.getWest(),
      north: b.getNorth(),
      east: b.getEast(),
    });
  }

  setMode(mode: MapMode, pos?: LatLng, headingDeg?: number): void {
    this.mode = mode;
    if (mode === 'ride') {
      const targetBearing = headingDeg ?? this.currentBearing;
      this.currentBearing = targetBearing;
      // Padding inferiore ampio: posiziona la bicicletta nel terzo inferiore dello schermo
      this.map.easeTo({
        center: pos ? [pos.lng, pos.lat] : this.map.getCenter(),
        pitch: 56,
        zoom: 17.3,
        bearing: targetBearing,
        padding: { top: 80, bottom: Math.round(window.innerHeight * 0.42), left: 0, right: 0 },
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
    this.bikeMarker.setRotation(headingDeg);

    if (!follow) return;
    if (this.mode === 'ride') {
      this.currentBearing = lerpAngleDeg(this.currentBearing, headingDeg, 0.25);
      // Zoom dinamico: più stretto a basse velocità / svolte, leggermente più ampio in velocità
      const dynamicZoom = speedKmh > 25 ? 16.4 : speedKmh > 15 ? 17.0 : 17.5;
      this.map.easeTo({
        center: [pos.lng, pos.lat],
        bearing: this.currentBearing,
        pitch: 56,
        zoom: dynamicZoom,
        padding: { top: 90, bottom: Math.round(window.innerHeight * 0.42), left: 0, right: 0 },
        duration: 420,
        easing: (t) => t,
      });
    } else {
      this.map.panTo([pos.lng, pos.lat], { duration: 400 });
    }
  }

  centerOn(pos: LatLng, zoom = 15.5): void {
    this.map.easeTo({ center: [pos.lng, pos.lat], zoom, duration: 500 });
  }

  setPheromones(cells: PheromoneCell[]): void {
    this.pendingCells = cells;
    if (!this.ready) return;

    const now = Date.now();
    const features = cells
      .map((cell) => {
        try {
          const w = decayedWeight(cell, now);
          const norm = Math.max(0, Math.min(1, 1 - Math.exp(-w / 4)));
          const ring = cellToBoundary(cell.h3, true); // [lng, lat][]
          ring.push(ring[0]);
          return {
            type: 'Feature' as const,
            properties: { intensity: norm, weight: w },
            geometry: { type: 'Polygon' as const, coordinates: [ring] },
          };
        } catch {
          return null;
        }
      })
      .filter((f): f is NonNullable<typeof f> => f !== null);

    const src = this.map.getSource('pheromones') as maplibregl.GeoJSONSource | undefined;
    src?.setData({ type: 'FeatureCollection', features });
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
    if (route.coordinates.length < 2) return;
    const bounds = new maplibregl.LngLatBounds();
    for (const c of route.coordinates) bounds.extend([c.lng, c.lat]);
    this.map.fitBounds(bounds, { padding: 72, pitch: 0, bearing: 0, duration: 600 });
  }

  setRecordedTrack(points: LatLng[]): void {
    this.pendingTrack = points;
    if (!this.ready) return;
    const src = this.map.getSource('recorded-track') as maplibregl.GeoJSONSource | undefined;
    if (points.length < 2) {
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
            coordinates: points.map((p) => [p.lng, p.lat]),
          },
        },
      ],
    });
  }

  setPlanEndpoints(start: LatLng | null, end: LatLng | null): void {
    this.startMarker?.remove();
    this.endMarker?.remove();
    this.startMarker = null;
    this.endMarker = null;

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
