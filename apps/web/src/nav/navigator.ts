import { bearingDeg, haversineM, snapToPolyline } from '../core/geo';
import type { LatLng, PlannedRoute, RouteStep, TrackPoint } from '../core/types';

export interface NavTelemetry {
  position: LatLng;
  headingDeg: number;
  speedKmh: number;
  accuracyM: number | null;
  offRoute: boolean;
  distRemainingM: number;
  timeRemainingSec: number;
  nextStep: RouteStep | null;
  distToTurnM: number;
  trackPoints: TrackPoint[];
  simulated: boolean;
}

/**
 * Motore di navigazione & registrazione traccia.
 * Supporta sia GPS reale dal manubrio sia simulazione percorso dalla scrivania.
 */
export class RideNavigator {
  private watchId: number | null = null;
  private simTimer: number | null = null;
  private wakeLock: WakeLockSentinel | null = null;
  private route: PlannedRoute | null = null;
  private stepIdx = 0;
  private announcedStepIdx = -1;
  private track: TrackPoint[] = [];
  private lastHeading = 0;
  private lastPos: LatLng = { lat: 41.894, lng: 12.482 };
  private simSegmentIdx = 0;
  private simProgress = 0;
  private voiceEnabled = true;
  private offRouteSinceMs: number | null = null;
  private lastRerouteMs = 0;

  onUpdate?: (telemetry: NavTelemetry) => void;
  onArrive?: (track: TrackPoint[]) => void;
  onError?: (msg: string) => void;
  onSpeak?: (text: string) => void;
  onOffRouteReroute?: (from: LatLng, destination: LatLng) => void;

  setVoiceEnabled(enabled: boolean): void {
    this.voiceEnabled = enabled;
  }

  /** Sostituisce il percorso attivo (es. dopo ricalcolo automatico off-route) senza interrompere la registrazione. */
  updateRoute(route: PlannedRoute): void {
    this.route = route;
    this.stepIdx = 0;
    this.announcedStepIdx = -1;
    this.offRouteSinceMs = null;
    this.speak('Percorso ricalcolato');
  }

  getLastPosition(): LatLng {
    return this.lastPos;
  }

  getLastHeading(): number {
    return this.lastHeading;
  }

  getTrack(): TrackPoint[] {
    return this.track.slice();
  }

  isActive(): boolean {
    return this.watchId !== null || this.simTimer !== null;
  }

  async startGps(route: PlannedRoute | null): Promise<void> {
    this.stop();
    this.route = route;
    this.stepIdx = 0;
    this.announcedStepIdx = -1;
    this.offRouteSinceMs = null;
    this.lastRerouteMs = 0;
    this.track = [];

    if (!('geolocation' in navigator)) {
      this.onError?.('Geolocalizzazione non supportata su questo dispositivo.');
      return;
    }

    await this.acquireWakeLock();

    this.watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const current: LatLng = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        const movedM = haversineM(this.lastPos, current);

        let heading = this.lastHeading;
        if (typeof pos.coords.heading === 'number' && Number.isFinite(pos.coords.heading) && (pos.coords.speed ?? 0) > 1) {
          heading = pos.coords.heading;
        } else if (movedM > 4) {
          heading = bearingDeg(this.lastPos, current);
        }

        const speedKmh =
          typeof pos.coords.speed === 'number' && Number.isFinite(pos.coords.speed)
            ? Math.max(0, pos.coords.speed * 3.6)
            : 0;

        this.handleFix(current, heading, speedKmh, pos.coords.accuracy ?? null, false);
      },
      (err) => {
        this.onError?.(`Errore GPS: ${err.message}`);
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 12000 }
    );
  }

  /** Simula una pedalata a ~18 km/h lungo il percorso per provare la UI course-up 3D senza uscire. */
  async startSimulation(route: PlannedRoute): Promise<void> {
    this.stop();
    this.route = route;
    this.stepIdx = 0;
    this.announcedStepIdx = -1;
    this.offRouteSinceMs = null;
    this.lastRerouteMs = 0;
    this.track = [];
    this.simSegmentIdx = 0;
    this.simProgress = 0;

    if (route.coordinates.length < 2) return;
    await this.acquireWakeLock();

    const speedMs = 5.2; // ~18.7 km/h
    const tickMs = 350;
    const stepMeters = speedMs * (tickMs / 1000);

    const firstHeading = bearingDeg(route.coordinates[0], route.coordinates[1]);
    this.handleFix(route.coordinates[0], firstHeading, speedMs * 3.6, 5, true);

    this.simTimer = window.setInterval(() => {
      const coords = this.route?.coordinates;
      if (!coords || this.simSegmentIdx >= coords.length - 1) {
        this.stop();
        this.onArrive?.(this.track.slice());
        return;
      }

      const a = coords[this.simSegmentIdx];
      const b = coords[this.simSegmentIdx + 1];
      const segLen = Math.max(1, haversineM(a, b));
      this.simProgress += stepMeters / segLen;

      while (this.simProgress >= 1 && this.simSegmentIdx < coords.length - 2) {
        this.simProgress -= 1;
        this.simSegmentIdx++;
      }

      if (this.simSegmentIdx >= coords.length - 1 || this.simProgress >= 1) {
        const end = coords[coords.length - 1];
        this.handleFix(end, this.lastHeading, 0, 5, true);
        this.stop();
        this.onArrive?.(this.track.slice());
        return;
      }

      const p1 = coords[this.simSegmentIdx];
      const p2 = coords[this.simSegmentIdx + 1];
      const interpolated: LatLng = {
        lat: p1.lat + (p2.lat - p1.lat) * this.simProgress,
        lng: p1.lng + (p2.lng - p1.lng) * this.simProgress,
      };
      const heading = bearingDeg(p1, p2);
      this.handleFix(interpolated, heading, speedMs * 3.6, 5, true);
    }, tickMs);
  }

  stop(): void {
    if (this.watchId !== null) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
    if (this.simTimer !== null) {
      window.clearInterval(this.simTimer);
      this.simTimer = null;
    }
    window.speechSynthesis?.cancel();
    this.releaseWakeLock();
  }

  private handleFix(
    position: LatLng,
    headingDeg: number,
    speedKmh: number,
    accuracyM: number | null,
    simulated: boolean
  ): void {
    this.lastPos = position;
    this.lastHeading = headingDeg;

    const lastPt = this.track[this.track.length - 1];
    if (!lastPt || haversineM(lastPt, position) >= 6) {
      this.track.push({
        lat: position.lat,
        lng: position.lng,
        ts: Date.now(),
        speedMs: speedKmh / 3.6,
        heading: headingDeg,
        accuracyM,
      });
    }

    let offRoute = false;
    let distRemainingM = 0;
    let timeRemainingSec = 0;
    let nextStep: RouteStep | null = null;
    let distToTurnM = 0;

    if (this.route && this.route.coordinates.length >= 2) {
      const snapped = snapToPolyline(position, this.route.coordinates);
      offRoute = snapped.distanceM > 45;

      // Ricalcolo automatico dopo 8s continuativi fuori percorso (solo GPS reale, cooldown 25s)
      const nowMs = Date.now();
      if (offRoute && !simulated && this.onOffRouteReroute) {
        if (this.offRouteSinceMs === null) {
          this.offRouteSinceMs = nowMs;
        } else if (nowMs - this.offRouteSinceMs >= 8000 && nowMs - this.lastRerouteMs >= 25_000) {
          const destination = this.route.coordinates[this.route.coordinates.length - 1];
          this.lastRerouteMs = nowMs;
          this.offRouteSinceMs = null;
          this.onOffRouteReroute(position, destination);
        }
      } else {
        this.offRouteSinceMs = null;
      }

      // Distanza residua dal punto agganciato alla fine della traccia
      distRemainingM = haversineM(snapped.snapped, this.route.coordinates[snapped.index + 1] || snapped.snapped);
      for (let i = snapped.index + 1; i < this.route.coordinates.length - 1; i++) {
        distRemainingM += haversineM(this.route.coordinates[i], this.route.coordinates[i + 1]);
      }
      const avgSpeedMs = speedKmh > 6 ? speedKmh / 3.6 : 4.2;
      timeRemainingSec = distRemainingM / avgSpeedMs;

      const steps = this.route.steps;
      if (steps.length > 0) {
        while (this.stepIdx < steps.length - 1) {
          const d = haversineM(position, steps[this.stepIdx].location);
          if (d < 22) {
            this.stepIdx++;
          } else {
            break;
          }
        }
        nextStep = steps[this.stepIdx] || null;
        if (nextStep) {
          distToTurnM = haversineM(position, nextStep.location);
          if (distToTurnM < 90 && this.announcedStepIdx !== this.stepIdx && nextStep.maneuverType !== 'depart') {
            this.announcedStepIdx = this.stepIdx;
            const prefix =
              nextStep.maneuverType === 'arrive'
                ? ''
                : `Tra ${Math.max(10, Math.round(distToTurnM / 10) * 10)} metri, `;
            this.speak(`${prefix}${nextStep.instruction}`);
          }
        }
      }
    }

    this.onUpdate?.({
      position,
      headingDeg,
      speedKmh,
      accuracyM,
      offRoute,
      distRemainingM,
      timeRemainingSec,
      nextStep,
      distToTurnM,
      trackPoints: this.track.slice(),
      simulated,
    });
  }

  private speak(text: string): void {
    this.onSpeak?.(text);
    if (!this.voiceEnabled || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'it-IT';
      u.rate = 1.05;
      window.speechSynthesis.speak(u);
    } catch {
      // TTS opzionale
    }
  }

  private async acquireWakeLock(): Promise<void> {
    try {
      if ('wakeLock' in navigator) {
        this.wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch {
      // Browser potrebbe negarlo in background o batteria scarica
    }
  }

  private releaseWakeLock(): void {
    this.wakeLock?.release().catch(() => {});
    this.wakeLock = null;
  }
}
