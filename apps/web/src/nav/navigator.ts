import { bearingDeg, haversineM, snapToPolyline } from '../core/geo';
import { estimateSpeedKmh, MAX_ACCURACY_M, MAX_BIKE_SPEED_KMH, type SpeedSample } from '../core/track';
import { watchPosition, type StopWatching } from '../services/geoSource';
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
  recording: 'on' | 'paused';
  /** false finché il GPS non dà un fix abbastanza preciso da essere registrato. */
  gpsGood: boolean;
}

/** Distanza minima tra due punti registrati (riduce il rumore da fermi e il peso in memoria). */
const MIN_POINT_SPACING_M = 6;

/**
 * Motore di navigazione & registrazione traccia (solo GPS reale).
 * La traccia viene notificata a ogni nuovo punto (`onTrackChange`) così il controller può
 * salvarla di continuo e riprenderla dopo un crash o una chiusura del browser.
 */
export class RideNavigator {
  private stopWatching: StopWatching | null = null;
  private starting = false;
  private wakeLock: WakeLockSentinel | null = null;
  /** Schermo tenuto acceso durante l'uscita (sempre nel browser, dove a schermo spento il GPS si ferma). */
  private keepScreenOn = true;
  private route: PlannedRoute | null = null;
  private stepIdx = 0;
  private announcedStepIdx = -1;
  private track: TrackPoint[] = [];
  private paused = false;
  private nextIsSegmentStart = false;
  private lastHeading = 0;
  private lastPos: LatLng | null = null;
  private speedSamples: SpeedSample[] = [];
  private smoothKmh = 0;
  private voiceEnabled = false;
  private offRouteSinceMs: number | null = null;
  private lastRerouteMs = 0;

  onUpdate?: (telemetry: NavTelemetry) => void;
  onTrackChange?: (track: TrackPoint[], paused: boolean) => void;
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

  getLastPosition(): LatLng | null {
    return this.lastPos;
  }

  getLastHeading(): number {
    return this.lastHeading;
  }

  getTrack(): TrackPoint[] {
    return this.track.slice();
  }

  isActive(): boolean {
    return this.stopWatching !== null || this.starting;
  }

  isPaused(): boolean {
    return this.paused;
  }

  /**
   * Avvia GPS + registrazione. Con `resumeTrack` continua una registrazione interrotta:
   * il primo punto nuovo apre un tratto separato (non si inventa la strada fatta nel frattempo).
   */
  async startGps(
    route: PlannedRoute | null,
    resumeTrack: TrackPoint[] = [],
    startPaused = false,
    keepScreenOn = true
  ): Promise<void> {
    this.stop();
    this.route = route;
    this.stepIdx = 0;
    this.announcedStepIdx = -1;
    this.offRouteSinceMs = null;
    this.lastRerouteMs = 0;
    this.speedSamples = [];
    this.smoothKmh = 0;
    this.track = resumeTrack.slice();
    this.paused = startPaused;
    this.nextIsSegmentStart = this.track.length > 0;

    this.starting = true;
    this.keepScreenOn = keepScreenOn;
    if (keepScreenOn) await this.acquireWakeLock();
    document.addEventListener('visibilitychange', this.onVisibilityChange);

    try {
      const stop = await watchPosition(
        (fix) => {
          if (!this.starting && !this.stopWatching) return; // arrivato dopo stop()
          const current: LatLng = { lat: fix.lat, lng: fix.lng };
          const movedM = this.lastPos ? haversineM(this.lastPos, current) : 0;
          // Velocità: quella del GPS se plausibile, altrimenti stimata su una finestra di qualche
          // secondo (mai tra due fix vicini: al chiuso darebbe centinaia di km/h da fermi)
          this.speedSamples.push({ lat: fix.lat, lng: fix.lng, ts: fix.ts, accuracyM: fix.accuracyM ?? undefined });
          this.speedSamples = this.speedSamples.filter((p) => fix.ts - p.ts <= 12_000);
          const gpsKmh =
            fix.speedMs != null && Number.isFinite(fix.speedMs) && (fix.accuracyM ?? 0) <= MAX_ACCURACY_M
              ? Math.max(0, fix.speedMs) * 3.6
              : null;
          const rawKmh = gpsKmh !== null && gpsKmh <= MAX_BIKE_SPEED_KMH ? gpsKmh : estimateSpeedKmh(this.speedSamples);
          // Leggera media mobile: il numero non "balla" a ogni fix
          this.smoothKmh = this.smoothKmh * 0.4 + rawKmh * 0.6;
          if (rawKmh === 0 && this.smoothKmh < 2) this.smoothKmh = 0;
          const speedMs = this.smoothKmh / 3.6;

          let heading = this.lastHeading;
          if (fix.headingDeg != null && Number.isFinite(fix.headingDeg) && speedMs > 1) {
            heading = fix.headingDeg;
          } else if (this.lastPos && movedM > 4) {
            heading = bearingDeg(this.lastPos, current);
          }

          this.handleFix(current, heading, speedMs * 3.6, fix.accuracyM, fix.ts);
        },
        (msg) => this.onError?.(msg)
      );
      if (this.starting) {
        this.stopWatching = stop;
      } else {
        stop(); // stop() chiamato mentre si avviava
      }
    } catch (err) {
      this.onError?.(err instanceof Error ? err.message : 'Impossibile avviare il GPS');
    } finally {
      this.starting = false;
    }
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.onTrackChange?.(this.track.slice(), true);
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.nextIsSegmentStart = this.track.length > 0;
    this.onTrackChange?.(this.track.slice(), false);
  }

  stop(): void {
    this.starting = false;
    if (this.stopWatching) {
      this.stopWatching();
      this.stopWatching = null;
    }
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    window.speechSynthesis?.cancel();
    this.releaseWakeLock();
  }

  /** Il wake lock viene rilasciato dal sistema quando la pagina va in background: lo si richiede al ritorno. */
  private onVisibilityChange = (): void => {
    if (document.visibilityState === 'visible' && this.stopWatching !== null && this.keepScreenOn) {
      void this.acquireWakeLock();
    } else if (document.visibilityState === 'hidden') {
      this.onTrackChange?.(this.track.slice(), this.paused);
    }
  };

  private handleFix(
    position: LatLng,
    headingDeg: number,
    speedKmh: number,
    accuracyM: number | null,
    ts: number
  ): void {
    this.lastPos = position;
    this.lastHeading = headingDeg;

    const gpsGood = accuracyM == null || accuracyM <= MAX_ACCURACY_M;
    if (!this.paused && gpsGood) {
      const lastPt = this.track[this.track.length - 1];
      if (this.nextIsSegmentStart || !lastPt || haversineM(lastPt, position) >= MIN_POINT_SPACING_M) {
        this.track.push({
          lat: position.lat,
          lng: position.lng,
          ts,
          speedMs: speedKmh / 3.6,
          heading: headingDeg,
          accuracyM,
          ...(this.nextIsSegmentStart ? { segmentStart: true } : {}),
        });
        this.nextIsSegmentStart = false;
        this.onTrackChange?.(this.track.slice(), false);
      }
    }

    let offRoute = false;
    let distRemainingM = 0;
    let timeRemainingSec = 0;
    let nextStep: RouteStep | null = null;
    let distToTurnM = 0;

    if (this.route && this.route.coordinates.length >= 2) {
      const snapped = snapToPolyline(position, this.route.coordinates);
      offRoute = snapped.distanceM > 45;

      // Ricalcolo automatico dopo 8s continuativi fuori percorso (cooldown 25s)
      const nowMs = Date.now();
      if (offRoute && this.onOffRouteReroute) {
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
      trackPoints: this.track,
      recording: this.paused ? 'paused' : 'on',
      gpsGood,
    });
  }

  /** Frase detta subito (es. conferma all'attivazione), se la guida vocale è accesa. */
  say(text: string): void {
    this.speak(text);
  }

  private speak(text: string): void {
    if (!this.voiceEnabled || !('speechSynthesis' in window)) return;
    this.onSpeak?.(text); // abbassa la radio solo se si parla davvero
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
      if ('wakeLock' in navigator && !this.wakeLock) {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener('release', () => {
          this.wakeLock = null;
        });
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
