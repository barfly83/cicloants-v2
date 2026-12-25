import { DEPOSIT_LOG_DAYS } from './abuse';
import { refreshOverview } from './overview';
import type { Env } from './types';

/** Giorno in ora italiana, "AAAA-MM-GG" (come le righe giornaliere della classifica). */
const ROME_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * Operazione oraria (Cron Trigger del Worker): le pulizie che prima pagavano le richieste degli utenti
 * e il riassunto della vista da lontano. Ogni passo è indipendente: se uno fallisce, gli altri vanno avanti.
 */
export async function runMaintenance(env: Env, now = Date.now()): Promise<void> {
  const steps: Array<[string, () => Promise<unknown>]> = [
    // Contatori dei limiti anti-abuso scaduti (orari e giornalieri)
    ['rate_limits', () => env.DB.prepare('DELETE FROM rate_limits WHERE expires_at < ?').bind(now).run()],
    // Codici di accesso monouso scaduti
    ['auth_nonces', () => env.DB.prepare('DELETE FROM auth_nonces WHERE expires_at < ?').bind(now).run()],
    // Registro dei depositi: serve solo per annullare quelli di chi bara, per 30 giorni
    [
      'deposit_log',
      () => env.DB.prepare('DELETE FROM deposit_log WHERE created_at < ?').bind(now - DEPOSIT_LOG_DAYS * 86_400_000).run(),
    ],
    // Classifica giornaliera: si tengono oggi e ieri
    [
      'rider_stats',
      () =>
        env.DB.prepare('DELETE FROM rider_stats WHERE length(period) = 10 AND period < ?')
          .bind(ROME_DAY.format(new Date(now - 2 * 86_400_000)))
          .run(),
    ],
    // Vista da lontano: si ricalcola solo se manca o se da allora sono arrivati depositi
    [
      'overview',
      async () => {
        const cached = await env.DB.prepare('SELECT updated_at FROM overview_cache WHERE id = 1').first<{ updated_at: number }>();
        const fresh =
          cached &&
          !(await env.DB.prepare('SELECT 1 FROM deposit_log WHERE created_at >= ? LIMIT 1').bind(cached.updated_at).first());
        if (!fresh) await refreshOverview(env.DB, now);
      },
    ],
  ];
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (err) {
      console.error(`Manutenzione: "${name}" non riuscita`, err);
    }
  }
}
