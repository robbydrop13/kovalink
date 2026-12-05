// Pont Slack : rattrapage des commandes envoyees pendant une panne du daemon.
//
// Slack ne rejoue un evenement que trois fois (tout de suite, +1 min, +5 min) : au-dela
// d'environ six minutes de panne, un `@kova <session>` est perdu. Au demarrage et a chaque
// reconnexion du socket, on relit donc les messages de Robin des dernieres 24 h (jamais
// avant la premiere mise en service du rattrapage) et on repasse dans `handleEnvelope`
// ceux qu'il n'a pas traites : `SeenStore`, persiste sur disque, garde chaque `canal:ts`
// traite, en direct comme en rattrapage. Toute la fenetre est relue, pas seulement ce qui
// suit le dernier message traite : un message perdu pendant une panne reste rattrapable
// meme si Robin en a envoye un autre, traite en direct, avant la reconnexion.
//
// Deux sources :
// - `search.messages` sur le jeton de Robin (scope `search:read`) : toutes les mentions du
//   bot par Robin, canaux publics, prives, DM et fils compris, en un appel. Le `thread_ts`
//   d'une reponse dans un fil est lu dans son permalien.
// - `conversations.history` du DM Robin <-> bot sur le jeton bot (`im:history`, deja
//   accorde) : la, Robin ecrit sans mentionner le bot.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '../logger.js';
import { paths } from '../paths.js';
import type { SlackEnvelope } from './logic.js';

/** Au-dela, un message n'est plus rattrape : trop vieux pour etre encore attendu. */
export const CATCHUP_WINDOW_MS = 24 * 60 * 60_000;
/** Cles gardees un peu plus longtemps que la fenetre, pour couvrir ses bords. */
const SEEN_TTL_MS = 2 * CATCHUP_WINDOW_MS;
const SEEN_MAX = 5000;
const SEARCH_PAGES_MAX = 5;

/** `canal:ts` d'un message, la cle de dedoublonnage du pont. */
export function seenKey(channel: string, ts: string): string {
  return `${channel}:${ts}`;
}

/** Date (ms) d'un `ts` Slack (`1796456174.504459`). */
export function tsToMs(ts: string): number {
  return Math.round(Number.parseFloat(ts) * 1000);
}

function msToTs(ms: number): string {
  return (ms / 1000).toFixed(6);
}

function tsGreater(a: string, b: string): boolean {
  return Number.parseFloat(a) > Number.parseFloat(b);
}

// --- Memoire des messages traites ------------------------------------------------

export interface SeenState {
  /** Premiere mise en service : rien d'anterieur n'est rejoue. */
  floorTs: string;
  /** `ts` du dernier message traite (diagnostic). */
  lastTs: string;
  /** `canal:ts` -> date de traitement (ms). */
  seen: Record<string, number>;
}

/**
 * Messages deja traites, persistes dans `~/.kovalink/slack-seen.json`. Premier demarrage
 * (fichier absent) : le curseur part de maintenant, rien d'anterieur n'est rejoue.
 */
export class SeenStore {
  private state: SeenState;

  constructor(
    private readonly file: string | null = join(paths.home(), 'slack-seen.json'),
    private readonly now: () => number = Date.now,
  ) {
    this.state = this.load();
  }

  private load(): SeenState {
    if (this.file) {
      try {
        const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<SeenState>;
        if (typeof raw.lastTs === 'string' && raw.seen && typeof raw.seen === 'object') {
          const floorTs = typeof raw.floorTs === 'string' ? raw.floorTs : raw.lastTs;
          return { floorTs, lastTs: raw.lastTs, seen: { ...raw.seen } };
        }
      } catch {
        /* absent ou illisible : on repart de maintenant */
      }
    }
    const start = msToTs(this.now());
    const fresh = { floorTs: start, lastTs: start, seen: {} };
    this.state = fresh;
    this.save();
    return fresh;
  }

  get lastTs(): string {
    return this.state.lastTs;
  }

  get floorTs(): string {
    return this.state.floorTs;
  }

  has(key: string): boolean {
    return key in this.state.seen;
  }

  /** Marque un message traite et avance le curseur. */
  mark(key: string, ts: string): void {
    const now = this.now();
    this.state.seen[key] = now;
    if (tsGreater(ts, this.state.lastTs)) this.state.lastTs = ts;
    for (const [k, at] of Object.entries(this.state.seen)) {
      if (now - at > SEEN_TTL_MS) delete this.state.seen[k];
    }
    const keys = Object.keys(this.state.seen);
    if (keys.length > SEEN_MAX) {
      keys
        .sort((a, b) => (this.state.seen[a] ?? 0) - (this.state.seen[b] ?? 0))
        .slice(0, keys.length - SEEN_MAX)
        .forEach((k) => delete this.state.seen[k]);
    }
    this.save();
  }

  private save(): void {
    if (!this.file) return;
    try {
      mkdirSync(paths.home(), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.state)}\n`, { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (e) {
      logger.warn('slack: memoire des messages traites non ecrite', { err: (e as Error).message });
    }
  }
}

// --- Logique pure ----------------------------------------------------------------

/** Un resultat de `search.messages`, reduit a ce que le pont lit. */
export interface SearchMatch {
  ts?: string;
  user?: string;
  text?: string;
  team?: string;
  permalink?: string;
  channel?: { id?: string; is_im?: boolean; is_mpim?: boolean };
}

/** Un message de `conversations.history`. */
export interface HistoryMessage {
  type?: string;
  subtype?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  team?: string;
}

/** `thread_ts` d'une reponse dans un fil, lu dans son permalien ; `null` hors fil. */
export function permalinkThreadTs(permalink: string | undefined): string | null {
  if (!permalink) return null;
  const m = /[?&]thread_ts=(\d+\.\d+)/.exec(permalink);
  return m?.[1] ?? null;
}

/** Point de depart du rattrapage : 24 h en arriere, jamais avant la mise en service. */
export function catchUpSince(floorTs: string, now: number, windowMs = CATCHUP_WINDOW_MS): string {
  const windowStart = msToTs(now - windowMs);
  return tsGreater(floorTs, windowStart) ? floorTs : windowStart;
}

/**
 * Requete de recherche. `after:` prend un jour et l'exclut, dans le fuseau du compte :
 * on recule de deux jours et on filtre ensuite par `ts`.
 */
export function searchQuery(botUserId: string, robin: string, sinceTs: string): string {
  const day = new Date(tsToMs(sinceTs) - 2 * 24 * 60 * 60_000).toISOString().slice(0, 10);
  return `<@${botUserId}> from:<@${robin}> after:${day}`;
}

/** Resultat de recherche -> enveloppe, comme si l'evenement etait arrive en direct. */
export function matchToEnvelope(m: SearchMatch, ctx: { teamId: string; botDm: string | null }): SlackEnvelope | null {
  const channel = m.channel?.id;
  if (!channel || !m.ts || !m.user) return null;
  const threadTs = permalinkThreadTs(m.permalink);
  const dm = m.channel?.is_im === true || m.channel?.is_mpim === true;
  return {
    team_id: ctx.teamId,
    event: {
      // Canal : `app_mention`. DM (au bot ou avec quelqu'un) : `message`, que `routeEvent`
      // range comme en direct.
      type: dm ? 'message' : 'app_mention',
      ...(dm ? { channel_type: m.channel?.is_mpim ? 'mpim' : 'im' } : {}),
      user: m.user,
      text: m.text ?? '',
      channel,
      ts: m.ts,
      ...(threadTs && threadTs !== m.ts ? { thread_ts: threadTs } : {}),
      ...(m.team ? { team: m.team } : {}),
    },
  };
}

/** Message du DM au bot -> enveloppe `message` im. */
export function dmToEnvelope(m: HistoryMessage, channel: string, teamId: string): SlackEnvelope | null {
  if (!m.ts) return null;
  return {
    team_id: teamId,
    event: {
      type: 'message',
      channel_type: 'im',
      channel,
      ts: m.ts,
      ...(m.user ? { user: m.user } : {}),
      ...(m.subtype ? { subtype: m.subtype } : {}),
      ...(m.bot_id ? { bot_id: m.bot_id } : {}),
      ...(m.thread_ts && m.thread_ts !== m.ts ? { thread_ts: m.thread_ts } : {}),
      ...(m.team ? { team: m.team } : {}),
      text: m.text ?? '',
    },
  };
}

// --- Rattrapage ------------------------------------------------------------------

export interface CatchUpDeps {
  botUserId: string;
  teamId: string;
  robin: string;
  /** DM Robin <-> bot, `null` si inconnu. */
  botDm: string | null;
  /** `search.messages` sur le jeton de Robin ; `null` sans jeton utilisateur. */
  search: ((query: string, page: number) => Promise<{ matches: SearchMatch[]; pages: number }>) | null;
  /** `conversations.history` sur le jeton bot. */
  history: (channel: string, oldest: string) => Promise<HistoryMessage[]>;
  seen: Pick<SeenStore, 'has' | 'floorTs'>;
  /** `SlackBridge.handleEnvelope` en mode rattrapage. */
  handle: (envelope: SlackEnvelope) => Promise<void>;
  now?: () => number;
  windowMs?: number;
}

export interface CatchUpResult {
  since: string;
  found: number;
  replayed: number;
  /** Source indisponible et pourquoi (`missing_scope`...), pour le journal. */
  skipped: string[];
}

const errCode = (e: unknown): string => (e as { data?: { error?: string } }).data?.error ?? (e as Error).message;

/**
 * Relit les messages de Robin depuis le dernier traite et repasse, du plus ancien au plus
 * recent, ceux que le pont n'a pas vus. Ne leve jamais.
 */
export async function runCatchUp(d: CatchUpDeps): Promise<CatchUpResult> {
  const now = (d.now ?? Date.now)();
  const since = catchUpSince(d.seen.floorTs, now, d.windowMs);
  const sinceNum = Number.parseFloat(since);
  const candidates = new Map<string, SlackEnvelope>();
  const skipped: string[] = [];

  if (d.search) {
    try {
      const query = searchQuery(d.botUserId, d.robin, since);
      for (let page = 1; page <= SEARCH_PAGES_MAX; page++) {
        const res = await d.search(query, page);
        for (const m of res.matches) {
          if (!m.ts || Number.parseFloat(m.ts) <= sinceNum || m.user !== d.robin) continue;
          const env = matchToEnvelope(m, { teamId: d.teamId, botDm: d.botDm });
          if (env?.event?.channel) candidates.set(seenKey(env.event.channel, m.ts), env);
        }
        if (page >= res.pages) break;
      }
    } catch (e) {
      skipped.push(`search:${errCode(e)}`);
    }
  } else {
    skipped.push('search:no_user_token');
  }

  if (d.botDm) {
    try {
      for (const m of await d.history(d.botDm, since)) {
        if (!m.ts || Number.parseFloat(m.ts) <= sinceNum || m.user !== d.robin) continue;
        const env = dmToEnvelope(m, d.botDm, d.teamId);
        if (env) candidates.set(seenKey(d.botDm, m.ts), env);
      }
    } catch (e) {
      skipped.push(`bot_dm:${errCode(e)}`);
    }
  }

  const todo = [...candidates.entries()]
    .filter(([key]) => !d.seen.has(key))
    .sort(([, a], [, b]) => Number.parseFloat(a.event?.ts ?? '0') - Number.parseFloat(b.event?.ts ?? '0'));
  let replayed = 0;
  for (const [, env] of todo) {
    try {
      await d.handle(env);
      replayed++;
    } catch (e) {
      logger.warn('slack: rattrapage, message en echec', { err: (e as Error).message });
    }
  }
  return { since, found: candidates.size, replayed, skipped };
}
