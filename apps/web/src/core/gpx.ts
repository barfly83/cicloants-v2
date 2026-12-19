import type { LatLng, PlannedRoute, TrackPoint } from './types';

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default:  return '&apos;';
    }
  });
}

/** Esporta un percorso pianificato in formato GPX 1.1 standard. */
export function routeToGpx(route: PlannedRoute): string {
  const name = escapeXml(route.label || 'Percorso CicloAnts');
  const iso = new Date().toISOString();
  const points = route.coordinates
    .map((p) => `      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lng.toFixed(6)}"></trkpt>`)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="CicloAnts v2" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${name}</name>
    <time>${iso}</time>
  </metadata>
  <trk>
    <name>${name}</name>
    <type>cycling</type>
    <trkseg>
${points}
    </trkseg>
  </trk>
</gpx>
`;
}

/**
 * Esporta un'uscita registrata in GPX 1.1 con orari; ogni pausa apre un nuovo <trkseg>.
 * Il file resta sul dispositivo: è la traccia COMPLETA (non tagliata), da non condividere a cuor leggero.
 */
export function trackToGpx(name: string, points: TrackPoint[]): string {
  const safeName = escapeXml(name || 'Uscita CicloAnts');
  const segs: TrackPoint[][] = [];
  for (const p of points) {
    if (segs.length === 0 || p.segmentStart) segs.push([]);
    segs[segs.length - 1].push(p);
  }
  const body = segs
    .map(
      (seg) =>
        `    <trkseg>\n${seg
          .map(
            (p) =>
              `      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lng.toFixed(6)}"><time>${new Date(p.ts).toISOString()}</time></trkpt>`
          )
          .join('\n')}\n    </trkseg>`
    )
    .join('\n');
  const t0 = points[0] ? new Date(points[0].ts).toISOString() : new Date().toISOString();

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="CicloAnts v2" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${safeName}</name>
    <time>${t0}</time>
  </metadata>
  <trk>
    <name>${safeName}</name>
    <type>cycling</type>
${body}
  </trk>
</gpx>
`;
}

/**
 * Estrae una sequenza di coordinate da un file GPX (supporta <trkpt> e <rtept>).
 * Usa un parser indipendente dal DOM per funzionare sia nel browser sia nei test Node.
 */
export function parseGpxTrack(xml: string): LatLng[] {
  const pts: LatLng[] = [];
  const tagRe = /<(?:trkpt|rtept)\b[^>]*>/gi;
  const latRe = /\blat=["'](-?\d+(?:\.\d+)?)["']/i;
  const lonRe = /\blon=["'](-?\d+(?:\.\d+)?)["']/i;

  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml)) !== null) {
    const tag = match[0];
    const latM = latRe.exec(tag);
    const lonM = lonRe.exec(tag);
    if (!latM || !lonM) continue;
    const lat = Number(latM[1]);
    const lng = Number(lonM[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (lat < -85 || lat > 85 || lng < -180 || lng > 180) continue;
    pts.push({ lat, lng });
  }
  return pts;
}

/**
 * Come `parseGpxTrack` ma restituisce punti con orario (<time>) e inizio dei <trkseg>.
 * Se il file non ha orari, li stima a 15 km/h così i filtri di pulizia restano coerenti.
 */
export function parseGpxTrackPoints(xml: string): TrackPoint[] {
  const out: TrackPoint[] = [];
  const re = /<trkseg\b[^>]*>|<(trkpt|rtept)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/gi;
  const latRe = /\blat=["'](-?\d+(?:\.\d+)?)["']/i;
  const lonRe = /\blon=["'](-?\d+(?:\.\d+)?)["']/i;
  const timeRe = /<time>([^<]+)<\/time>/i;
  let newSeg = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    if (!m[1]) {
      newSeg = true;
      continue;
    }
    const latM = latRe.exec(m[2]);
    const lonM = lonRe.exec(m[2]);
    if (!latM || !lonM) continue;
    const lat = Number(latM[1]);
    const lng = Number(lonM[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85 || Math.abs(lng) > 180) continue;
    const t = m[3] ? timeRe.exec(m[3]) : null;
    const ts = t ? Date.parse(t[1].trim()) : NaN;
    out.push({ lat, lng, ts, segmentStart: newSeg && out.length > 0 ? true : undefined });
    newSeg = false;
  }

  if (out.some((p) => !Number.isFinite(p.ts))) {
    let t = Date.now() - 3_600_000;
    for (let i = 0; i < out.length; i++) {
      if (i > 0) {
        const a = out[i - 1];
        const b = out[i];
        const dLat = (b.lat - a.lat) * 111_320;
        const dLng = (b.lng - a.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180);
        t += (Math.hypot(dLat, dLng) / 4.2) * 1000; // ~15 km/h
      }
      out[i].ts = Math.round(t);
    }
  }
  return out;
}

/** Avvia il download locale di un file testuale nel browser. */
export function downloadTextFile(filename: string, content: string, mime = 'application/gpx+xml'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
