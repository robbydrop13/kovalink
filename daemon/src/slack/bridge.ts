// Pont Slack : etat des commandes en cours. Aucune E/S directe : Slack passe par
// `SlackApi` (bouchonnable), l'ecriture dans le pane par `send` (KeyGate.emitText, le
// meme chemin que l'iPhone), la fin de tour par `onTurnClosed` (TurnEndDetector, ou le
// sondage du JSONL de `poll`).
import type { ActionResponse, Pane, Prompt } from '@kovalink/protocol';
import { audit } from '../audit.js';
import { logger } from '../logger.js';
import { analyzeTurnEnd, finalTurnText, type RawLine } from '../transcript/jsonl.js';
import {
  authorizeEvent,
  Dedupe,
  formatReply,
  formatSessionList,
  formatUnresolved,
  mentionedUserIds,
  originMarker,
  paneMessage,
  parseCommand,
  namesSession,
  DEFAULT_SESSION,
  resolveSession,
  resolveTarget,
  routeEvent,
  slackToPlain,
  type Origin,
  type SlackEnvelope,
} from './logic.js';

/** Ce que le pont demande a Slack. Implementation reelle dans `socket.ts`. */
export interface SlackApi {
  post(channel: string, threadTs: string, text: string): Promise<void>;
  react(channel: string, ts: string, name: string): Promise<void>;
  unreact(channel: string, ts: string, name: string): Promise<void>;
  /** Nom affichable d'un utilisateur, `null` si inconnu. Mis en cache par l'appelant. */
  userName(userId: string): Promise<string | null>;
}

export interface BridgeDeps {
  api: SlackApi;
  /** Jeton de Robin : repondre la ou le bot n'est pas (DM avec quelqu'un). Absent = chemin bot seul. */
  userApi?: SlackApi | null;
  /** `botDm` : DM Robin <-> bot, connu seulement quand `userApi` est actif. */
  identity: { botUserId: string; teamId: string; botDm?: string | null };
  allowedUserId: () => string;
  jobTimeoutMs: () => number;
  panes: () => Pane[];
  pane: (paneId: number) => Pane | undefined;
  /** Relecture de `list-panes` avant de resoudre un nom. */
  refresh: () => Promise<void>;
  /** KeyGate.emitText : le chemin de l'iPhone, gardes comprises. */
  send: (paneId: number, text: string) => Promise<ActionResponse>;
  /** Question en attente sur le pane, si elle est lisible. */
  currentQuestion: (paneId: number) => Promise<string | null>;
  /** Fin bornee du JSONL de la session du pane, vide si inconnue. */
  transcript: (paneId: number) => RawLine[];
  /**
   * Messages deja traites, persistes (`SeenStore`) : un message rattrape apres une panne
   * n'est jamais livre deux fois, meme si Slack le rejoue aussi. Absent = memoire seule.
   */
  seen?: { has(key: string): boolean; mark(key: string, ts: string): void } | null;
  /** Noms des sessions endormies par `sleeper` (`sleeper list --json`). Absent : aucune. */
  sleeping?: () => Promise<string[]>;
  /**
   * Reveille une session endormie et attend qu'elle soit vivante (`sleeper wake <nom> --why slack`).
   * Rend vrai si elle l'est. Absent : une session endormie n'est pas joignable.
   */
  wake?: (name: string) => Promise<boolean>;
  now?: () => number;
}

export const MAX_QUEUE = 5;
/** Au dela, on cesse de suivre un tour : la file ne doit jamais rester bloquee. */
export const HARD_CAP_MS = 6 * 60 * 60_000;
/**
 * Sondage du JSONL tant qu'un message Slack attend ou tourne sur un pane. Le spinner de
 * Kova (`working`) reste allume tant qu'un sous-agent tourne en fond, session pourtant
 * libre : son front descendant ne suffit pas a dater la fin du tour.
 */
export const POLL_MS = 3_000;

export const REACT = {
  delivered: 'hourglass_flowing_sand',
  queued: 'hourglass',
  done: 'white_check_mark',
  awaiting: 'raising_hand',
  failed: 'x',
} as const;

interface Job {
  paneId: number;
  name: string;
  origin: Origin;
  /** `ts` du message de Robin : c'est lui qui porte les reactions. */
  msgTs: string;
  text: string;
  sentAt: number | null;
  delivered: boolean;
  reaction: string | null;
  lastQuestion: string | null;
  timer: NodeJS.Timeout | null;
  capTimer: NodeJS.Timeout | null;
  poll: NodeJS.Timeout | null;
  /** `lastTs` du dernier tour clos vu par le sondage : chaque tour n'est examine qu'une fois. */
  seenTs?: string | null;
}

/** Ligne ajoutee a un message rattrape : l'heure d'envoi, pour que l'agent juge s'il tient encore. */
export function lateNote(ts: string): string {
  const at = new Date(Math.round(Number.parseFloat(ts) * 1000));
  const hhmm = at.toLocaleString('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `(Sent on Slack ${hhmm} Paris time while the Kova bridge was down, delivered late.)`;
}

export class SlackBridge {
  private readonly active = new Map<number, Job>();
  private readonly queues = new Map<number, Job[]>();
  private readonly dedupe = new Dedupe();
  private readonly names = new Map<string, string>();
  /** `lastTs` du dernier tour qui a clos un message, par pane : le sondage et le front descendant le voient tous deux. */
  private readonly lastClosed = new Map<number, string>();
  private readonly now: () => number;
  /** Reveils en cours, par nom : deux messages pour la meme session endormie partagent le meme. */
  private readonly waking = new Map<string, Promise<boolean>>();
  private stopped = false;

  constructor(private readonly d: BridgeDeps) {
    this.now = d.now ?? Date.now;
  }

  // --- Entree : un evenement Slack -------------------------------------------

  /** `late` : message rattrape apres une panne (`catchup.ts`), l'agent est prevenu du retard. */
  async handleEnvelope(envelope: SlackEnvelope, opts: { late?: boolean } = {}): Promise<void> {
    const ev = envelope.event;
    if (!ev) return;
    if (!this.dedupe.firstTime([envelope.event_id, ev.channel && ev.ts ? `${ev.channel}:${ev.ts}` : undefined])) {
      logger.debug('slack: evenement deja traite', { eventId: envelope.event_id });
      return;
    }
    const route = routeEvent(ev, {
      botUserId: this.d.identity.botUserId,
      botDm: this.d.userApi ? (this.d.identity.botDm ?? null) : null,
    });
    // Avant l'autorisation : les messages des autres dans les DM de Robin ne sont pas des
    // tentatives, rien a journaliser.
    if (route === null) return;
    const auth = authorizeEvent(envelope, { allowedUserId: this.d.allowedUserId(), teamId: this.d.identity.teamId });
    if (!auth.ok) {
      if (auth.notable) {
        // Jamais le contenu : qui, ou, pourquoi.
        logger.info('slack: mention ignoree', { user: ev.user ?? null, channel: ev.channel ?? null, reason: auth.reason });
        audit({
          deviceId: 'slack',
          action: 'slack.ignored',
          result: 'denied',
          detail: `user=${ev.user ?? '-'} channel=${ev.channel ?? '-'} reason=${auth.reason}`,
        });
      } else {
        // Jamais le contenu : de quoi diagnostiquer un rejet (route, type, origine).
        logger.debug('slack: evenement ignore', {
          reason: auth.reason,
          route,
          type: ev.type,
          subtype: ev.subtype ?? null,
          botId: ev.bot_id ?? null,
          user: ev.user ?? null,
          channel: ev.channel ?? null,
          channelType: ev.channel_type ?? null,
          ts: ev.ts ?? null,
        });
      }
      return;
    }
    if (!ev.channel || !ev.ts) return;
    const key = `${ev.channel}:${ev.ts}`;
    if (this.d.seen?.has(key)) {
      logger.debug('slack: message deja traite avant', { channel: ev.channel, ts: ev.ts });
      return;
    }
    this.d.seen?.mark(key, ev.ts);

    const origin: Origin = { channel: ev.channel, threadTs: ev.thread_ts ?? ev.ts, asUser: route === 'user' };
    await this.d.refresh().catch(() => undefined);
    const asleep = await this.asleep();
    const panes = this.d.panes();
    const cmd = parseCommand(ev.text ?? '', this.d.identity.botUserId, {
      isSession: (w) => namesSession(w, panes, asleep),
      fallback: DEFAULT_SESSION,
    });

    if (cmd.kind === 'list') {
      await this.notice(origin, formatSessionList(panes, asleep));
      return;
    }
    if (cmd.message === '') {
      await this.notice(origin, `Nothing to send to \`${cmd.session}\`. Usage: \`@kova [session] <message>\` (no session: claap-agent) or \`@kova list\``);
      return;
    }
    let r = resolveTarget(cmd.session, panes, asleep);
    if (!r.ok && r.reason === 'asleep') {
      const name = r.name;
      await this.notice(origin, `\`${name}\` was asleep, waking it up. Your message follows once it is back.`);
      logger.info('slack: session endormie, reveil', { session: name, channel: origin.channel });
      const woke = await this.wakeShared(name);
      await this.d.refresh().catch(() => undefined);
      const again = resolveSession(name, this.d.panes());
      audit({
        deviceId: 'slack',
        action: 'slack.wake',
        result: woke && again.ok ? 'ok' : 'error',
        detail: `session=${name} channel=${origin.channel} ts=${ev.ts}`,
      });
      if (!woke || !again.ok) {
        await this.notice(origin, `Could not wake \`${name}\`. Open it in Kova, then send the message again.`);
        return;
      }
      r = again;
    }
    if (!r.ok) {
      await this.notice(origin, formatUnresolved(cmd.session, r, asleep));
      return;
    }

    let plain = slackToPlain(cmd.message, await this.resolveNames(cmd.message));
    if (opts.late) plain = `${plain}\n\n${lateNote(ev.ts)}`;
    const job: Job = {
      paneId: r.pane.id,
      name: r.name,
      origin,
      msgTs: ev.ts,
      text: paneMessage(plain, origin),
      sentAt: null,
      delivered: false,
      reaction: null,
      lastQuestion: null,
      timer: null,
      capTimer: null,
      poll: null,
    };
    audit({
      deviceId: 'slack',
      action: 'slack.command',
      paneId: r.pane.id,
      result: 'ok',
      detail: `session=${r.name} channel=${origin.channel} ts=${ev.ts} len=${plain.length}${opts.late ? ' late=1' : ''}`,
    });
    logger.info('slack: commande acceptee', { paneId: r.pane.id, session: r.name, channel: origin.channel, len: plain.length, late: opts.late === true });
    await this.enqueue(job);
  }

  /** Sessions endormies ; une lecture en echec vaut aucune (le pont repond comme avant). */
  private async asleep(): Promise<string[]> {
    if (!this.d.sleeping) return [];
    return this.d.sleeping().catch(() => []);
  }

  private wakeShared(name: string): Promise<boolean> {
    const wake = this.d.wake;
    if (!wake) return Promise.resolve(false);
    let p = this.waking.get(name);
    if (!p) {
      p = wake(name)
        .catch(() => false)
        .finally(() => this.waking.delete(name));
      this.waking.set(name, p);
    }
    return p;
  }

  private async resolveNames(text: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const id of mentionedUserIds(text)) {
      let name = this.names.get(id) ?? null;
      if (name === null) {
        name = await this.d.api.userName(id).catch(() => null);
        if (name) this.names.set(id, name);
      }
      if (name) out.set(id, name);
    }
    return out;
  }

  // --- File par session --------------------------------------------------------

  private async enqueue(job: Job): Promise<void> {
    if (!this.active.has(job.paneId)) {
      await this.start(job);
      return;
    }
    const q = this.queues.get(job.paneId) ?? [];
    if (q.length >= MAX_QUEUE) {
      void this.notice(job.origin, `Queue full for \`${job.name}\` (${MAX_QUEUE} pending). Try again once it is done.`);
      void this.react(job, REACT.failed);
      return;
    }
    q.push(job);
    this.queues.set(job.paneId, q);
    await this.markQueued(job);
  }

  private async start(job: Job): Promise<void> {
    this.active.set(job.paneId, job);
    const pane = this.d.pane(job.paneId);
    if (!pane) return this.fail(job, `Session \`${job.name}\` is gone from Kova.`);
    if (pane.awaiting) {
      await this.notifyAwaiting(job, await this.d.currentQuestion(job.paneId).catch(() => null));
      await this.notice(job.origin, 'Message not delivered. Answer in Kova, then send it again.');
      return this.finish(job);
    }
    // Tour en cours : le texte tape maintenant se perdrait. On attend la fin du tour.
    if (this.busy(pane)) {
      await this.markQueued(job);
      this.arm(job);
      return;
    }
    await this.deliver(job);
  }

  private async deliver(job: Job): Promise<void> {
    job.sentAt = this.now();
    let res: ActionResponse;
    try {
      res = await this.d.send(job.paneId, job.text);
    } catch (e) {
      return this.fail(job, `Delivery to \`${job.name}\` failed: ${(e as Error).message}`);
    }
    if (!res.applied) {
      if (res.reason === 'became_awaiting') {
        await this.notifyAwaiting(job, await this.d.currentQuestion(job.paneId).catch(() => null));
        await this.notice(job.origin, 'Message not delivered. Answer in Kova, then send it again.');
        return this.finish(job);
      }
      return this.fail(job, `Delivery to \`${job.name}\` failed: ${res.reason ?? 'unknown reason'}`);
    }
    // La fin de tour a pu arriver pendant l'envoi (tour tres court) : `finish` l'a deja
    // retire, rien a armer.
    if (this.active.get(job.paneId) !== job) return;
    job.delivered = true;
    if (job.reaction) await this.unreact(job, job.reaction);
    job.reaction = REACT.delivered;
    await this.react(job, job.reaction);
    job.timer = setTimeout(() => {
      job.timer = null;
      void this.notice(job.origin, `Still running on \`${job.name}\`, check Kova. I will reply here when the turn ends.`);
    }, this.d.jobTimeoutMs());
    job.timer.unref?.();
    job.capTimer = setTimeout(() => {
      job.capTimer = null;
      logger.warn('slack: suivi abandonne, tour trop long', { paneId: job.paneId });
      this.finish(job);
    }, HARD_CAP_MS);
    job.capTimer.unref?.();
    this.arm(job);
  }

  /** Session occupee : une question attend, ou le spinner tourne ET le JSONL dit le tour ouvert. */
  private busy(pane: Pane): boolean {
    if (pane.awaiting) return true;
    if (!pane.working) return false;
    return !analyzeTurnEnd(this.d.transcript(pane.id)).closed;
  }

  private async markQueued(job: Job): Promise<void> {
    if (job.reaction === REACT.queued) return;
    job.reaction = REACT.queued;
    await this.react(job, REACT.queued);
  }

  private arm(job: Job): void {
    if (job.poll) return;
    job.poll = setInterval(() => void this.poll(job.paneId), POLL_MS);
    job.poll.unref?.();
  }

  /**
   * Minuteur de `arm` : livre le message en attente des que la session se libere, puis
   * clot le tour des que le JSONL le dit clos. Public pour les tests.
   */
  async poll(paneId: number): Promise<void> {
    const job = this.active.get(paneId);
    const pane = this.d.pane(paneId);
    // La fermeture du pane passe par `onPaneClosed`.
    if (!job || !pane) return;
    if (!job.delivered) {
      // `sentAt` pose : livraison deja en cours.
      if (job.sentAt === null && !this.busy(pane)) await this.deliver(job);
      return;
    }
    if (pane.awaiting) return;
    const lines = this.d.transcript(paneId);
    const a = analyzeTurnEnd(lines);
    if (!a.closed || a.lastTs === job.seenTs) return;
    job.seenTs = a.lastTs;
    await this.onTurnClosed(pane, lines);
  }

  private finish(job: Job): void {
    if (job.timer) clearTimeout(job.timer);
    if (job.capTimer) clearTimeout(job.capTimer);
    if (job.poll) clearInterval(job.poll);
    job.timer = null;
    job.capTimer = null;
    job.poll = null;
    if (this.active.get(job.paneId) !== job) return;
    this.active.delete(job.paneId);
    const q = this.queues.get(job.paneId);
    const next = q?.shift();
    if (q && q.length === 0) this.queues.delete(job.paneId);
    if (next) void this.start(next);
  }

  private async fail(job: Job, message: string): Promise<void> {
    logger.warn('slack: echec de livraison', { paneId: job.paneId });
    await this.notice(job.origin, message);
    if (job.reaction) await this.unreact(job, job.reaction);
    await this.react(job, REACT.failed);
    this.finish(job);
  }

  // --- Sorties de Kova ----------------------------------------------------------

  /** Tour clos (TurnEndDetector, sans seuil de duree). Seuls les tours lances de Slack. */
  async onTurnClosed(pane: Pane, lines: RawLine[]): Promise<void> {
    const job = this.active.get(pane.id);
    if (!job || job.sentAt === null) return;
    // Meme tour vu deux fois (sondage puis front descendant) : il a deja clos un message.
    const turnTs = analyzeTurnEnd(lines).lastTs;
    if (turnTs !== null && this.lastClosed.get(pane.id) === turnTs) return;
    const final = finalTurnText(lines);
    const anchorAt = final.anchorTs ? Date.parse(final.anchorTs) : NaN;
    // Tour long (images en base64...) : le message humain sort du tail borne. Si tout le
    // tail est posterieur a l'envoi, le tour ne peut etre que le notre.
    const tailStart = Math.min(...lines.map((l) => (l.timestamp ? Date.parse(l.timestamp) : NaN)).filter(Number.isFinite));
    const ours =
      (final.anchor ?? '').includes(originMarker(job.origin)) ||
      (Number.isFinite(anchorAt) && anchorAt >= job.sentAt - 1_000) ||
      (final.anchor === null && Number.isFinite(tailStart) && tailStart >= job.sentAt - 1_000);
    if (!ours) {
      // Fin du tour d'AVANT (Mac ou iPhone) : notre message est encore en file chez Claude.
      logger.debug('slack: fin de tour etrangere au message slack', { paneId: pane.id });
      return;
    }
    if (turnTs !== null) this.lastClosed.set(pane.id, turnTs);
    this.finish(job);
    for (const chunk of formatReply(final.text)) await this.post(job.origin, chunk);
    if (job.reaction) await this.unreact(job, job.reaction);
    if (job.lastQuestion !== null) await this.unreact(job, REACT.awaiting);
    await this.react(job, REACT.done);
  }

  /** Question detectee sur un pane : seulement si un message Slack y est en cours. */
  async onPrompt(prompt: Prompt, pane: Pane): Promise<void> {
    const job = this.active.get(pane.id);
    if (!job || !job.delivered) return;
    const question = prompt.state === 'parsed' ? prompt.question : '';
    if (job.lastQuestion === question) return;
    await this.notifyAwaiting(job, question || null);
  }

  onPaneClosed(paneId: number): void {
    if (this.stopped) return;
    const job = this.active.get(paneId);
    const queued = this.queues.get(paneId) ?? [];
    this.queues.delete(paneId);
    this.lastClosed.delete(paneId);
    for (const q of queued) {
      void this.notice(q.origin, `Session \`${q.name}\` was closed in Kova. Message not delivered.`);
      void this.react(q, REACT.failed);
    }
    if (job) void this.fail(job, `Session \`${job.name}\` was closed in Kova before the turn ended.`);
  }

  private async notifyAwaiting(job: Job, question: string | null): Promise<void> {
    const first = job.lastQuestion === null;
    job.lastQuestion = question ?? '';
    const q = question ? `\n> ${question.replace(/\n/g, '\n> ')}` : '';
    await this.notice(job.origin, `Session \`${job.name}\` is waiting for your input in Kova.${q}`);
    if (first) await this.react(job, REACT.awaiting);
  }

  // --- Slack, sans jamais lever ----------------------------------------------------

  /** Le bot n'est pas dans la conversation : Robin y parle en son nom. */
  private apiFor(o: Origin): SlackApi {
    return o.asUser && this.d.userApi ? this.d.userApi : this.d.api;
  }

  /** La reponse du tour : dans le fil d'origine, au nom de Robin si le bot n'y est pas. */
  private async post(o: Origin, text: string): Promise<void> {
    try {
      await this.apiFor(o).post(o.channel, o.threadTs, text);
    } catch (e) {
      logger.warn('slack: envoi du message en echec', { channel: o.channel, err: (e as Error).message });
    }
  }

  /**
   * Messages du pont (erreurs, liste, attente...). Dans un DM avec quelqu'un, ils ne
   * partent pas au nom de Robin sous les yeux de l'autre : ils vont dans le DM au bot.
   */
  private async notice(o: Origin, text: string): Promise<void> {
    const botDm = this.d.identity.botDm;
    if (!o.asUser || !botDm) return this.post(o, text);
    try {
      await this.d.api.post(botDm, '', `_About your @kova command in a DM:_ ${text}`);
    } catch (e) {
      logger.warn('slack: envoi du message en echec', { channel: botDm, err: (e as Error).message });
    }
  }

  private async react(job: Job, name: string): Promise<void> {
    try {
      await this.apiFor(job.origin).react(job.origin.channel, job.msgTs, name);
    } catch (e) {
      logger.debug('slack: reaction en echec', { name, err: (e as Error).message });
    }
  }

  private async unreact(job: Job, name: string): Promise<void> {
    try {
      await this.apiFor(job.origin).unreact(job.origin.channel, job.msgTs, name);
    } catch (e) {
      logger.debug('slack: retrait de reaction en echec', { name, err: (e as Error).message });
    }
  }

  /** Pour les tests et le diagnostic. */
  pending(paneId: number): { active: boolean; queued: number } {
    return { active: this.active.has(paneId), queued: this.queues.get(paneId)?.length ?? 0 };
  }

  /**
   * Arret du daemon. Les suivis en cours sont abandonnes SANS rien poster : l'arret vide
   * ensuite la liste des panes, et chaque pane « ferme » postait « was closed in Kova » et
   * un x sur un message pourtant livre (redemarrage du 09/12 20:55, admin-manager).
   */
  stop(): void {
    this.stopped = true;
    for (const job of this.active.values()) {
      if (job.timer) clearTimeout(job.timer);
      if (job.capTimer) clearTimeout(job.capTimer);
      if (job.poll) clearInterval(job.poll);
    }
    this.active.clear();
    this.queues.clear();
  }
}
