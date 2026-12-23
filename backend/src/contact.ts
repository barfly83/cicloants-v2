/**
 * Modulo di contatto del sito (cicloants.github.io): il messaggio diventa una issue in un repository
 * GitHub privato, così chi sviluppa CicloAnts riceve una email da GitHub senza che il suo indirizzo
 * compaia da nessuna parte. Il server non salva né il messaggio né l'IP: conta solo, per un giorno,
 * quanti messaggi arrivano da una rete (impronta anonima, vedi networkTag).
 */

export const CONTACT_TOPICS = {
  segnalazione: 'Segnalazione',
  idea: 'Idea',
  collaborazione: 'Collaborazione',
  altro: 'Altro',
} as const;
export type ContactTopic = keyof typeof CONTACT_TOPICS;

/** Messaggi al giorno dalla stessa rete, e in tutto. */
export const DAILY_CONTACT_PER_NET = 5;
export const DAILY_CONTACT_GLOBAL = 60;
/** Chi compila il modulo in meno di così è quasi certamente un programma. */
export const MIN_FILL_MS = 3000;

export interface ContactMessage {
  topic: ContactTopic;
  message: string;
  name: string;
  reply: string;
}

export type ContactCheck =
  | { ok: true; spam: false; value: ContactMessage }
  | { ok: true; spam: true }
  | { ok: false; error: string };

const clean = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max) : '';

/**
 * Controlla il modulo. `spam: true` = trappola per programmi scattata (campo nascosto compilato o
 * modulo inviato troppo in fretta): si risponde "ok" senza inoltrare, così il programma non impara.
 */
export function checkContact(body: Record<string, unknown>): ContactCheck {
  if (clean(body.website, 200) !== '') return { ok: true, spam: true };
  const elapsed = Number(body.elapsedMs);
  if (!Number.isFinite(elapsed) || elapsed < MIN_FILL_MS) return { ok: true, spam: true };

  const topic = (typeof body.topic === 'string' && body.topic in CONTACT_TOPICS ? body.topic : 'altro') as ContactTopic;
  const message = clean(body.message, 4000);
  if (message.length < 10) return { ok: false, error: 'Scrivi qualche parola in più (almeno 10 caratteri).' };
  return { ok: true, spam: false, value: { topic, message, name: clean(body.name, 80), reply: clean(body.reply, 200) } };
}

/** Niente @menzioni né #riferimenti involontari nella issue (non devono avvisare nessunə). */
function defuse(text: string): string {
  return text.replace(/@/g, '@\u200b').replace(/#(\d)/g, '#\u200b$1');
}

export function contactIssue(m: ContactMessage, now = Date.now()): { title: string; body: string } {
  const firstLine = m.message.split('\n')[0].slice(0, 70);
  const when = new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', dateStyle: 'medium', timeStyle: 'short' }).format(now);
  const quoted = defuse(m.message)
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
  const lines = [
    `**Tipo:** ${CONTACT_TOPICS[m.topic]}`,
    `**Nome:** ${m.name ? defuse(m.name) : '—'}`,
    `**Come ricontattare:** ${m.reply ? defuse(m.reply) : '— (nessun contatto lasciato)'}`,
    `**Arrivato:** ${when}`,
    '',
    quoted,
    '',
    '<sub>Dal modulo di contatto di cicloants.github.io</sub>',
  ];
  return { title: `[${CONTACT_TOPICS[m.topic]}] ${defuse(firstLine)}`, body: lines.join('\n') };
}

export async function sendContactIssue(repo: string, token: string, m: ContactMessage): Promise<boolean> {
  const issue = contactIssue(m);
  const res = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'cicloants-api',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ title: issue.title, body: issue.body }),
  });
  return res.ok;
}
