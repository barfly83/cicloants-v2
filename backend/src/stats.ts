/**
 * Velocità media di un'uscita per la classifica "più veloce".
 *
 * Tempo in movimento e distanza li misura il telefono (il server riceve solo celle, senza orari),
 * quindi si controlla che siano plausibili rispetto ai km che il server calcola dalle celle:
 * - almeno 5 minuti in movimento e 1 km depositato;
 * - distanza dichiarata compatibile con le celle (le celle perdono inizio e fine tagliati per la
 *   privacy, quindi la distanza del telefono è un po' più lunga);
 * - media tra 5 e 45 km/h.
 * Altrimenti 0: l'uscita conta per i km ma non per la classifica della velocità.
 */
export function plausibleRideSpeedKmh(rideKm: number, distanceM: number, movingSec: number): number {
  if (!(movingSec >= 300) || !(distanceM > 0) || !(rideKm >= 1)) return 0;
  const declaredKm = distanceM / 1000;
  if (declaredKm < rideKm * 0.8 || declaredKm > rideKm * 1.3 + 1.6) return 0;
  const speed = (distanceM / movingSec) * 3.6;
  return speed >= 5 && speed <= 45 ? Math.round(speed * 10) / 10 : 0;
}
