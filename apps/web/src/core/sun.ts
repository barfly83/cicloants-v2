/**
 * Elevazione del sole (gradi) in un luogo e momento, con le formule semplificate NOAA
 * (precisione ~1°, più che sufficiente per scegliere tra mappa diurna e notturna).
 */
export function solarElevationDeg(date: Date, lat: number, lng: number): number {
  const rad = Math.PI / 180;
  const dayMs = 86_400_000;
  // Giorni giuliani dal 1° gennaio 2000 alle 12:00 UTC
  const d = date.getTime() / dayMs + 2440587.5 - 2451545.0;

  const meanLong = (280.46 + 0.9856474 * d) % 360;
  const meanAnomaly = ((357.528 + 0.9856003 * d) % 360) * rad;
  const eclipticLong = (meanLong + 1.915 * Math.sin(meanAnomaly) + 0.02 * Math.sin(2 * meanAnomaly)) * rad;
  const obliquity = (23.439 - 0.0000004 * d) * rad;

  const declination = Math.asin(Math.sin(obliquity) * Math.sin(eclipticLong));
  const rightAscension = Math.atan2(Math.cos(obliquity) * Math.sin(eclipticLong), Math.cos(eclipticLong));

  const gmstHours = (18.697374558 + 24.06570982441908 * d) % 24;
  const localSiderealDeg = gmstHours * 15 + lng;
  const hourAngle = (localSiderealDeg * rad) - rightAscension;

  const latR = lat * rad;
  const sinElev =
    Math.sin(latR) * Math.sin(declination) + Math.cos(latR) * Math.cos(declination) * Math.cos(hourAngle);
  return Math.asin(Math.max(-1, Math.min(1, sinElev))) / rad;
}

/**
 * Prossimo momento (con precisione di ~5 minuti) in cui la mappa passa da chiara a scura o
 * viceversa, entro 26 ore. Serve per far durare la scelta a mano solo fino all'alba/tramonto.
 */
export function nextLightChange(from: Date, lat: number, lng: number): Date {
  const start = isDark(from, lat, lng);
  const step = 5 * 60_000;
  for (let t = from.getTime() + step; t < from.getTime() + 26 * 3600_000; t += step) {
    if (isDark(new Date(t), lat, lng) !== start) return new Date(t);
  }
  return new Date(from.getTime() + 12 * 3600_000);
}

/** Notte "da mappa scura": dal tramonto civile in poi (sole sotto i -3°, il cielo è già buio per leggere). */
export function isDark(date: Date, lat: number, lng: number): boolean {
  return solarElevationDeg(date, lat, lng) < -3;
}
