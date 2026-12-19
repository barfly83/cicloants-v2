import type { LatLng, PlannedRoute } from './types';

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
