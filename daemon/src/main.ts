#!/usr/bin/env node
import { existsSync } from 'node:fs';
import type { Server as HttpsServer } from 'node:https';
import type { FastifyInstance } from 'fastify';
import type { Pane } from '@kovalink/protocol';
import { purgeAudit } from './audit.js';
import { loadConfig, saveConfig } from './config.js';
import { installLaunchAgent, uninstallLaunchAgent } from './install.js';
import {
  detectLiveInstance,
  EXIT_ALREADY_RUNNING,
  EXIT_NO_LISTENER,
  writeInstanceLock,
} from './lock.js';
import { UploadStore } from './fs/uploads.js';
import { KovaIpc } from './kova/ipc.js';
import { KeyGate } from './kova/keygate.js';
import { PaneStore, type WorkingTransition } from './kova/panes.js';
import { ASK_POLL_MS, AskBoard } from './kova/asks.js';
import { ATTENTION_CACHE_MS, AttentionBoard, execAttn } from './attention.js';
import { LAYOUT_POLL_MS, LayoutGate } from './kova/layoutPoll.js';
import { purgeOrphanRaws, RAW_PURGE_INTERVAL_MS, realRawPurgeDeps } from './kova/rawPurge.js';
import { logger } from './logger.js';
import { runPair } from './pair.js';
import { paths, transcriptPath } from './paths.js';
import { answerPrompt } from './prompt/answer.js';
import { PromptDetector, type AwaitingPrompt } from './prompt/detector.js';
import { PromptRefs } from './prompt/refs.js';
import { PromptState } from './prompt/state.js';
import { CountsPusher } from './push/counts.js';
import { PushNotifier, sessionNameAllowed } from './push/policy.js';
import { PushSender } from './push/sender.js';
import { knownBackend, startPeerRefresh } from './net/tailscale.js';
import { hasTailnetBind, TAILNET_OK, tailnetState, tailnetStep, tailscaleUp } from './net/tailnet.js';
import { allowedBinds, BIND_RESCAN_MS, currentBinds } from './security/bind.js';
import {
  CERT_CHECK_INTERVAL_MS,
  CERT_RETRY_MS,
  CertificateError,
  loopbackCertificate,
  certExpiresAt,
  ensureCertificate,
  sameMaterial,
  type TlsMaterial,
} from './security/tls.js';
import { loadMasterSecret } from './security/token.js';
import { POWER_POLL_MS, readAcPower, readPmset, SleepAssertion } from './sleep.js';
import { slackOff, startSlack, type SlackHandle } from './slack/socket.js';
import type { RawLine } from './transcript/jsonl.js';
import { clearRuntimeState, initRuntimeState, updateRuntimeState } from './state.js';
import { runStatus } from './status.js';
import { readTailLines } from './transcript/session.js';
import { TranscriptTailer } from './transcript/tailer.js';
import { TurnEndDetector, type TurnEndPrompt } from './turnEnd.js';
import { Hub } from './server/hub.js';
import { createHttpServer } from './server/index.js';
import { AuthFailures, RateLimiter } from './server/rate.js';
import { NonceStore, type Services } from './server/services.js';
import { listSleeping, wakeSleeping } from './sleeper.js';

const DAEMON_VERSION = '0.1.0';

/**
 * Detection de reveil apres veille. Le seuil est a 30 s, pas a 5 : sous 30 s, un saut
 * d'horloge est presque toujours une famine de boucle d'evenements ou un regroupement de
 * minuteries, pas une veille. Et meme au dela, Kova est sonde avant qu'on casse l'IPC.
 */
const CLOCK_TICK_MS = 1_000;
const CLOCK_JUMP_MS = 30_000;

async function run(): Promise<void> {
  // Contrainte 5 : jamais root.
  if (process.getuid?.() === 0) {
    process.stderr.write('kovalinkd refuse de demarrer en root.\n');
    process.exit(1);
  }

  const cfgFile = paths.config();
  if (!existsSync(cfgFile)) saveConfig(loadConfig());
  const cfg = (): ReturnType<typeof loadConfig> => loadConfig();
  const config = cfg();

  // Instance unique. Deux daemons poseraient deux assertions d'alimentation, ecriraient
  // dans le meme journal d'audit et parleraient tous deux a Kova : le second doit sortir,
  // pas se contenter d'echouer sur le port.
  //
  // La detection n'ecrit RIEN. Le verrou n'est pose qu'apres une ecoute reellement
  // etablie, sans quoi une instance qui echoue sur EADDRINUSE ecraserait le verrou de
  // celle qui fonctionne, et laisserait un daemon fantome se declarer demarre.
  const live = await detectLiveInstance(config.port);
  if (live) {
    const detail =
      live.kind === 'lock'
        ? `pid ${live.lock.pid}, depuis ${live.lock.startedAt}`
        : `le port ${live.port} est deja pris`;
    process.stderr.write(
      `kovalinkd tourne deja (${detail}).\n` +
        `Arrete le d abord : launchctl bootout gui/$(id -u)/io.claap.kovalinkd\n`,
    );
    process.exit(EXIT_ALREADY_RUNNING);
  }
  purgeAudit();
  // CA-129 : les captures `.raw` des Kova morts partent a la corbeille, au demarrage
  // puis une fois par jour. Verdict par `ps -p <pid> -o comm=`, jamais `kill(pid, 0)`.
  const purgeRaws = (): void => {
    try {
      purgeOrphanRaws(realRawPurgeDeps);
    } catch (e) {
      logger.warn('purge .raw en echec', { err: (e as Error).message });
    }
  };
  purgeRaws();
  const rawPurgeTimer = setInterval(purgeRaws, RAW_PURGE_INTERVAL_MS);
  rawPurgeTimer.unref?.();

  const master = loadMasterSecret();
  // Bloc C : purge des `.part` abandonnes depuis plus de 24 h. Un transfert coupe et
  // jamais repris ne doit pas laisser un fichier cache dans un dossier de projet.
  const uploads = new UploadStore(cfg);
  const purgedParts = uploads.purge();
  if (purgedParts > 0) logger.info('transferts abandonnes purges', { n: purgedParts });
  const ipc = new KovaIpc();
  const panes = new PaneStore();
  const refs = new PromptRefs();
  const prompts = new PromptState(ipc, refs);
  const tailer = new TranscriptTailer();
  const asks = new AskBoard(ipc);
  const attention = new AttentionBoard(execAttn);
  // Le tailer sert de PREUVE de soumission a KeyGate : un message dans le JSONL est un
  // message que Claude a lu. Il est construit avant, pour cette seule raison.
  const keygate = new KeyGate(ipc, panes, prompts, tailer);
  const push = new PushSender(cfg);
  // Le cadran du poignet ne lit pas le WebSocket : ces nombres partent en push
  // silencieux, avec leur propre anti-rebond par appareil.
  const counts = new CountsPusher({
    send: (payload, targets) => push.sendCounts(payload, targets),
  });
  const sleep = new SleepAssertion(() => cfg().preventSleep);

  const nonces = new NonceStore();
  const services: Services = {
    cfg,
    daemonVersion: DAEMON_VERSION,
    master,
    ipc,
    panes,
    keygate,
    prompts,
    refs,
    asks,
    attention,
    // Seul chemin vers `KeyGate.emitAnswer` : relecture, hash, awaitingSince, index.
    answer: (req, deviceId) => answerPrompt({ panes, prompts, keygate, nonces }, req, deviceId),
    tailer,
    sleep,
    rate: new RateLimiter(),
    authFailures: new AuthFailures(),
    nonces,
  };
  const hub = new Hub(services, { onCounts: (snapshot) => counts.update(snapshot) });

  // --- Flux Kova ---------------------------------------------------------

  const refreshTabs = async (): Promise<void> => {
    try {
      panes.setTabs(await ipc.listTabs());
    } catch {
      /* Kova vient de tomber, le reconnecteur s'en charge */
    }
  };

  /**
   * Porte de diffusion de la mise en page (`layoutSignature`, `LayoutGate`). Kova n'emet
   * AUCUN evenement quand un onglet est renomme, deplace ou cree vide : son `subscribe` ne
   * connait que `focus`, `pane-open`, `pane-close`, `pane-working` et `pane-status`. Sans
   * relecture, l'ordre et les noms des onglets restaient figes dans l'app jusqu'au
   * prochain redemarrage du daemon (mesure le 12 septembre 2026 : l'onglet « Notes »
   * deplace en 2e position sur le Mac, toujours en 8e sur l'iPhone). On relit donc
   * `list-tabs` + `list-panes` a chaque `focus` et toutes les `LAYOUT_POLL_MS`.
   */
  const layout = new LayoutGate();
  /**
   * Relecture de la mise en page.
   *
   * DEUX portes, pas une. La relecture du magasin (`setTabs` + `replaceAll`) a lieu
   * TOUJOURS : c'est la seule chose qui relit le vrai `working` et le vrai `awaiting` de
   * Kova, et la seule voie de convergence apres un evenement perdu. Seule la DIFFUSION
   * est gardee par la signature. Avant, le retour anticipe sautait aussi la relecture :
   * l'etat du magasin pouvait rester faux indefiniment.
   */
  const refreshLayout = async (reason: string): Promise<void> => {
    try {
      const [tabs, rawPanes] = await Promise.all([ipc.listTabs(), ipc.listPanes()]);
      panes.setTabs(tabs);
      panes.replaceAll(rawPanes);
      // Les erreurs de pane ne font pas partie de `layoutSignature` : le poussoir
      // silencieux doit les voir meme quand rien d'autre n'a change.
      hub.syncCounts();
      if (!layout.changed(tabs, rawPanes)) return;
      hub.pushPanesSnapshot();
      logger.debug('mise en page relue', { reason });
    } catch {
      /* Kova vient de tomber, le reconnecteur s'en charge */
    }
  };
  const layoutTimer = setInterval(() => void refreshLayout('sondage'), LAYOUT_POLL_MS);
  layoutTimer.unref?.();
  services.refreshLayout = refreshLayout;

  /**
   * Questions des agents (`kova ask`). Kova n'emet aucun evenement quand une question
   * arrive, ni quand elle est repondue sur le Mac : on sonde sa carte. Une question qui
   * devient visible (posee, ou de retour d'un report) part en notification, une seule
   * fois, parce que la porte de diffusion d'`AskBoard` ne la signale qu'au front.
   */
  const refreshAsks = async (reason: string): Promise<void> => {
    const { changed, appeared } = await asks.refresh();
    if (!changed) return;
    hub.pushAsks();
    logger.debug('questions des agents relues', { reason, n: asks.snapshot().asks.length });
    for (const ask of appeared) {
      logger.info('question d\'un agent', { askId: ask.id, from: ask.from, waiting: ask.waiting });
      // Choix de Robin (11/11) : seuls les chiefs sonnent. La question reste sur la carte
      // de Kova et dans la liste de KovaLink, seule la notification tombe.
      if (!sessionNameAllowed(ask.from, cfg().push.sessions)) {
        logger.info('push de question supprime, session hors de push.sessions', { askId: ask.id, from: ask.from });
        continue;
      }
      void push.sendAsk(ask, badge());
    }
  };
  const askTimer = setInterval(() => void refreshAsks('sondage'), ASK_POLL_MS);
  askTimer.unref?.();
  services.refreshAsks = refreshAsks;

  /**
   * File d'attention (`attn`). Rien ne previent quand une entree arrive ou se ferme : on
   * relit toutes les 10 s, et le message `asks` repart quand le compte `waitsOnYou` bouge
   * (une entree `now` ouverte ou fermee). Un `attn` absent ou en echec garde la derniere
   * lecture, jamais une file videe en silence.
   */
  const refreshAttention = async (reason: string): Promise<void> => {
    try {
      // Toujours une lecture neuve : le cache de 10 s doublerait sinon l'intervalle du sondage.
      await attention.fresh();
    } catch (e) {
      logger.debug('file d\'attention illisible', { reason, err: (e as Error).message });
      return;
    }
    hub.syncWaitsOnYou();
  };
  // Mac secondaire : aucun sondage, `attn` n'y est pas celui de Robin (`roleGuard.ts`).
  let attentionTimer: NodeJS.Timeout | undefined;
  if (cfg().role !== 'secondary') {
    void refreshAttention('demarrage');
    attentionTimer = setInterval(() => void refreshAttention('sondage'), ATTENTION_CACHE_MS);
    attentionTimer.unref?.();
  }
  services.refreshAttention = refreshAttention;

  /** Relecture complete de `list-panes`, puis diffusion. Jamais sur le chemin d'une requete. */
  const refreshPanes = async (reason: string): Promise<void> => {
    try {
      panes.replaceAll(await ipc.listPanes());
      hub.pushPanesSnapshot();
      logger.debug('panes relus', { reason });
    } catch (e) {
      logger.warn('relecture des panes en echec', { reason, err: (e as Error).message });
    }
  };

  ipc.on('snapshot', (data: unknown) => {
    const d = data as { panes?: Record<string, unknown>[]; app_active?: boolean; focus?: { id?: number } };
    if (Array.isArray(d.panes)) panes.replaceAll(d.panes);
    panes.appActive = d.app_active === true;
    panes.focusPaneId = typeof d.focus?.id === 'number' ? d.focus.id : null;
    void refreshTabs().then(() => hub.pushPanesSnapshot());
    sleep.reconcile(panes.anyWorking());
  });

  ipc.on('event', (ev: Record<string, unknown>) => {
    switch (ev['event']) {
      case 'ping':
        return;
      case 'focus': {
        panes.appActive = ev['app_active'] === true;
        const raw = ev['pane'] as Record<string, unknown> | undefined;
        const pane = raw ? panes.upsertRaw(raw) : null;
        panes.focusPaneId = pane?.id ?? null;
        hub.pushPaneEvent({
          t: 'pane.event',
          ev: 'focus',
          appActive: panes.appActive,
          reason: String(ev['reason'] ?? ''),
          pane,
        });
        void refreshLayout('focus');
        return;
      }
      case 'pane-status': {
        const paneId = Number(ev['pane_id']);
        const awaiting = ev['awaiting'] === true;
        const awaitingSince = (ev['awaiting_since'] as string | null) ?? null;
        // Un `awaiting: false` de Kova ne leve pas un `awaiting` synthetise par le
        // daemon (`PromptDetector`) : Kova dit `false` pendant qu'une question attend.
        if (!awaiting && panes.isSyntheticAwaiting(paneId)) return;
        panes.setAwaiting(paneId, awaiting, awaitingSince);
        // `awaiting` n'est PAS un declencheur de notification sur cette machine (D1) :
        // on relaie l'etat, on ne pousse rien.
        if (!awaiting) refs.invalidatePane(paneId);
        prompts.invalidate(paneId);
        hub.pushPaneEvent({ t: 'pane.event', ev: 'pane-status', paneId, awaiting, awaitingSince });
        return;
      }
      case 'pane-working': {
        const paneId = Number(ev['pane_id']);
        const working = ev['working'] === true;
        // Un pane ouvert APRES le daemon nait en `agent: null` (un shell), et Kova ne
        // reemet pas le pane quand `claude` y demarre : `pane-working` ne porte que le
        // booleen. Sans relecture, la detection de fin de tour et de prompt ignorait ce
        // pane pour toujours (`agent !== 'claude'`). Mesure sur un pane jetable.
        if (working && (panes.get(paneId)?.agent ?? null) === null) void refreshPanes('agent inconnu');
        panes.setWorking(paneId, working);
        // Le tour suivant a commence : l'ancienne fin de tour n'est plus a rejouer.
        if (working) hub.forgetPrompt(paneId);
        hub.pushPaneEvent({ t: 'pane.event', ev: 'pane-working', paneId, working });
        sleep.reconcile(panes.anyWorking());
        return;
      }
      case 'pane-open': {
        const pane = panes.upsertRaw(ev['pane'] as Record<string, unknown>);
        hub.pushPaneEvent({ t: 'pane.event', ev: 'pane-open', pane });
        void refreshLayout('pane-open');
        return;
      }
      case 'pane-close': {
        const paneId = Number(ev['pane_id']);
        const window = Number(ev['window'] ?? 0);
        const tab = Number(ev['tab'] ?? 0);
        panes.remove(paneId, window, tab);
        refs.invalidatePane(paneId);
        hub.forgetPrompt(paneId);
        hub.pushPaneEvent({ t: 'pane.event', ev: 'pane-close', paneId, window, tab });
        void refreshLayout('pane-close');
        return;
      }
      default:
        // Evenement inconnu : ignore silencieusement, jamais une erreur.
        return;
    }
  });

  ipc.on('status', (status: 'up' | 'down' | 'reconnecting', pid: number | null) => {
    hub.pushDaemonStatus(status, pid);
    updateRuntimeState({ kova: { status, pid } });
    // CA-123 : Kova est absent depuis `KOVA_DOWN_AFTER_MS`. Les panes n'existent plus,
    // on ne les laisse pas fantomes dans la liste de l'app : liste videe, instantane
    // vide diffuse, tails detaches par les evenements `close`, assertion relachee.
    if (status === 'down') {
      const n = panes.all().length;
      panes.replaceAll([]);
      panes.setTabs([]);
      // La signature DOIT repartir de zero avec la liste. Sinon, quand le
      // rafraichissement de `ready` echoue (528 fois dans le journal, timeout IPC de
      // 5 s), le sondage suivant recalculait la MEME signature qu'avant la coupure,
      // repartait aussitot, et la liste des panes restait vide indefiniment.
      layout.reset();
      asks.reset();
      hub.pushPanesSnapshot();
      hub.pushAsks();
      sleep.reconcile(false);
      if (n > 0) logger.info('kova absent, liste des panes videe', { panes: n });
    }
  });

  /**
   * Premier rafraichissement apres une connexion : `list-panes` echoue parfois (Kova
   * vient de demarrer, ou repond au dela de 5 s). Trois tentatives bornees, pas une
   * boucle : sans elles, la liste restait vide jusqu'au sondage suivant, ou pour
   * toujours quand la signature n'avait pas bouge.
   */
  const READY_REFRESH_TRIES = 3;
  const READY_REFRESH_DELAY_MS = 1_000;
  const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms).unref?.();
    });
  ipc.on('ready', () => {
    void (async () => {
      for (let attempt = 1; attempt <= READY_REFRESH_TRIES; attempt++) {
        try {
          panes.replaceAll(await ipc.listPanes());
          await refreshTabs();
          hub.pushPanesSnapshot();
          return;
        } catch (e) {
          logger.warn('rafraichissement initial en echec', {
            attempt,
            tries: READY_REFRESH_TRIES,
            err: (e as Error).message,
          });
        }
        if (attempt < READY_REFRESH_TRIES) await wait(READY_REFRESH_DELAY_MS);
      }
    })();
  });

  // Debut ou fin de la fenetre de demarrage d'un pane : l'app doit le voir tout de suite.
  panes.on('launching', () => hub.pushPanesSnapshot());

  panes.on('close', (paneId: number) => {
    const pane = panes.get(paneId);
    const sessionId = pane?.agent_session_id ?? null;
    if (sessionId) tailer.detach(sessionId);
  });

  // --- Regles anti-bruit par evenement (PRD 4.4) --------------------------
  // Un seul chemin de notification pour la fin de tour (D1) ET la question detectee
  // (A6) : session ouverte sur un telephone VIVANT au premier plan, Robin devant son
  // Mac (suspension 60 s). Le reste (reglages d'appareil, heures calmes, plafond) est
  // decide dans `PushSender`, et la categorie `KL_AWAITING_*` vient de `categoryForPrompt`.
  // Le meme compte que la pastille des questions du telephone : prompts de permission
  // et questions `kova ask` ouvertes, dedoublonnes par pane (voir `needs.ts`).
  const badge = (): number => hub.waitsOnYou();
  const notifier = new PushNotifier({
    isWatchedLive: (sessionId, paneId, now) => hub.isWatching(sessionId, paneId, now),
    isMacFocused: (paneId) => panes.appActive && panes.focusPaneId === paneId,
    pane: (paneId) => panes.get(paneId),
    isRefValid: (ref) => refs.resolve(ref) !== null,
    // Badge d'icone : le nombre REEL de panes en attente. Il valait 1 en dur.
    send: (prompt, pane) => push.send(prompt, pane, { cfg: cfg() }, badge()),
    allowedSessions: () => cfg().push.sessions,
  });

  // --- Detection d'un prompt de permission (lot 2, A6) ---------------------

  const promptDetector = new PromptDetector(panes, prompts, refs);
  promptDetector.on('prompt', (prompt: AwaitingPrompt, pane: Pane) => {
    // L'etat de la liste d'abord : la ligne passe en `Attend ta reponse` (PRD A2).
    hub.pushPaneEvent({
      t: 'pane.event',
      ev: 'pane-status',
      paneId: pane.id,
      awaiting: true,
      awaitingSince: prompt.awaitingSince,
    });
    hub.pushPrompt(prompt);
    notifier.notify(prompt, pane);
  });
  promptDetector.on('resolved', (paneId: number) => {
    // Une question reglee sur le Mac pendant la suspension ne doit plus notifier.
    notifier.cancel(paneId);
    hub.pushPaneEvent({ t: 'pane.event', ev: 'pane-status', paneId, awaiting: false, awaitingSince: null });
    hub.pushPrompt({ state: 'none', paneId });
  });

  // --- Detection de fin de tour et push (D1) ------------------------------

  const detector = new TurnEndDetector(panes, refs, cfg);
  detector.on('turn-end', (prompt: TurnEndPrompt, pane: Pane) => {
    hub.pushPrompt(prompt);
    notifier.notify(prompt, pane);
  });

  panes.on('working', (t: WorkingTransition) => {
    if (!t.working) refs.sweep();
  });

  // --- Pont Slack (`@kova <session> <message>`) ----------------------------
  // Eteint sans jetons dans le Trousseau. Meme chemin d'ecriture que l'iPhone (KeyGate),
  // meme detection de fin de tour et de question que les notifications.
  // Eteint aussi sur un Mac secondaire, jetons presents ou non : un seul Mac repond a Slack.
  const slack: SlackHandle = cfg().role === 'secondary'
    ? slackOff()
    : startSlack({
      allowedUserId: () => cfg().slack.allowedUserId,
      jobTimeoutMs: () => cfg().slack.jobTimeoutMs,
      panes: () => panes.all(),
      pane: (paneId) => panes.get(paneId),
      refresh: () => refreshLayout('slack'),
      send: (paneId, text) => keygate.emitText(paneId, text, 'slack'),
      sleeping: () => listSleeping(),
      wake: (name) => wakeSleeping(name),
      currentQuestion: async (paneId) => {
        const p = await prompts.current(paneId, panes.get(paneId)?.awaiting_since ?? null);
        return p.state === 'parsed' ? p.question : null;
      },
      transcript: (paneId) => {
        const p = panes.get(paneId);
        const sessionId = p?.agent_session_id ?? p?.claude_session_id;
        return p?.agent === 'claude' && sessionId ? readTailLines(transcriptPath(p.cwd, sessionId)) : [];
      },
    });
  detector.on('turn-closed', (pane: Pane, _sessionId: string, lines: RawLine[]) => {
    void slack.bridge?.onTurnClosed(pane, lines);
  });
  promptDetector.on('prompt', (prompt: AwaitingPrompt, pane: Pane) => {
    void slack.bridge?.onPrompt(prompt, pane);
  });
  panes.on('close', (paneId: number) => slack.bridge?.onPaneClosed(paneId));

  ipc.start();
  // Rafraichissement de fond de l'etat Tailscale : jamais sur le chemin d'une requete.
  const stopPeerRefresh = startPeerRefresh(undefined, () => hub.pushLinkChanges({ status: ipc.state, pid: ipc.pid }));

  // --- Ecouteurs HTTPS ---------------------------------------------------

  // Le daemon demarre sur n'importe quel tailnet. Certificat Tailscale absent, expire ou
  // emis pour un autre tailnet : ecoute sur la loopback seule (certificat auto-signe), pont
  // Slack, IPC Kova et notifications intacts, et le certificat Tailscale est reessaye chaque
  // minute ; des qu'il vient, les ecouteurs Tailscale s'ouvrent (05/12/2026 : sortie en 3 a
  // chaque demarrage sur le tailnet lempire.co, 155 relances, un @kova de Robin perdu).
  const certTsDns = config.tsDns;
  const tryTailnetCert = (): { tls: TlsMaterial } | { err: string } => {
    if (!certTsDns) return { err: 'Aucun nom MagicDNS dans ~/.kovalink/config.json (`tsDns`).' };
    try {
      return { tls: ensureCertificate(certTsDns) };
    } catch (e) {
      return { err: e instanceof CertificateError ? e.message : (e as Error).message };
    }
  };
  const first = tryTailnetCert();
  let tailnetCert = 'tls' in first;
  let tls: TlsMaterial;
  if ('tls' in first) {
    tls = first.tls;
  } else {
    logger.error('certificat TLS Tailscale indisponible : ecoute locale seule, pont Slack maintenu, nouvel essai chaque minute', {
      err: first.err,
    });
    process.stderr.write(`${first.err}\n`);
    tls = loopbackCertificate();
  }
  const servers = new Map<string, FastifyInstance>();

  const reconcileBinds = async (): Promise<void> => {
    const wanted = new Set(allowedBinds(currentBinds(), tailnetCert));
    for (const [addr, app] of servers) {
      if (wanted.has(addr)) continue;
      servers.delete(addr);
      await app.close();
      logger.info('ecouteur ferme', { addr });
    }
    for (const addr of wanted) {
      if (servers.has(addr)) continue;
      try {
        const app = await createHttpServer(services, hub, tls, uploads);
        await app.listen({ host: addr, port: config.port });
        servers.set(addr, app);
        logger.info('ecouteur ouvert', { addr, port: config.port });
      } catch (e) {
        logger.warn('ecouteur en echec', { addr, err: (e as Error).message });
      }
    }
  };
  initRuntimeState({
    pid: process.pid,
    version: DAEMON_VERSION,
    startedAt: new Date().toISOString(),
    binds: [],
    port: config.port,
    kova: { status: ipc.state, pid: ipc.pid },
    tsDns: config.tsDns,
    certExpiresAt: certExpiresAt(),
  });
  await reconcileBinds();

  // Zero ecouteur est une erreur FATALE : un daemon qui se declare demarre sans rien
  // ecouter est un fantome, et il ne doit surtout pas toucher au verrou d'une autre
  // instance. La loopback est toujours disponible : n'avoir aucun ecouteur signifie
  // que le port est pris, donc qu'une autre instance vit.
  if (servers.size === 0) {
    const message =
      `Aucun ecouteur n a pu etre ouvert sur le port ${config.port}. ` +
      `Une autre instance le detient probablement, ou le port est occupe par un autre programme.`;
    logger.error('aucun ecouteur', { port: config.port });
    process.stderr.write(`${message}\n`);
    ipc.stop();
    process.exit(EXIT_NO_LISTENER);
  }

  // L'ecoute est etablie : on peut enfin revendiquer le verrou.
  const acquired = writeInstanceLock();
  if ('heldBy' in acquired) {
    process.stderr.write(
      `kovalinkd tourne deja (pid ${acquired.heldBy.pid}, depuis ${acquired.heldBy.startedAt}).\n`,
    );
    ipc.stop();
    await Promise.all([...servers.values()].map((srv) => srv.close()));
    process.exit(EXIT_ALREADY_RUNNING);
  }
  const lock = acquired;
  // Sans adresse Tailscale le telephone ne joint pas ce Mac : le dire, et tenter une
  // fois de reconnecter un Tailscale simplement arrete (`net/tailnet.ts`).
  let tailnet = TAILNET_OK;
  const watchTailnet = (): void => {
    const binds = [...servers.keys()];
    const listening = hasTailnetBind(binds);
    const backend = knownBackend();
    const step = tailnetStep(tailnet, listening, backend, Date.now(), { autoUp: cfg().tailscaleAutoUp !== false });
    tailnet = step.state;
    if (step.recoveredAfterMs !== null) logger.info('ecoute tailscale retablie', { afterMs: step.recoveredAfterMs });
    if (step.warn) logger.warn('aucune ecoute tailscale, le telephone ne peut pas joindre ce Mac', { backend });
    if (step.tryUp) {
      logger.info('tailscale arrete, tentative de reconnexion');
      void tailscaleUp().then((err) =>
        err ? logger.warn('tailscale up en echec', { err }) : logger.info('tailscale up accepte'),
      );
    }
    updateRuntimeState({ binds, tailnet: tailnetState(tailnet, listening, backend) });
  };
  watchTailnet();
  // L'adresse Tailscale n'existe qu'une fois Tailscale demarre : on re-scanne.
  const bindTimer = setInterval(() => void reconcileBinds().then(watchTailnet), BIND_RESCAN_MS);
  bindTimer.unref?.();

  // --- Anti-veille : sur secteur, le Mac ne dort jamais (`sleep.ts`) -------
  // Posee ici et pas plus haut : `state.json` doit exister pour en garder la preuve.
  sleep.onChange = (state) => updateRuntimeState({ sleep: state });
  const watchPower = (): void => {
    // Le reglage du capot est relu aussi : Robin peut le changer a la main.
    void Promise.all([readAcPower(), readPmset()]).then(([onAc, pm]) => {
      sleep.setPower(onAc);
      sleep.setLidKnown(pm.disabled, pm.sleepMin);
    });
  };
  updateRuntimeState({ sleep: sleep.state });
  // L'alimentation puis le reglage du capot, lus ensemble : un 1 laisse par un daemon
  // tue net est remis a 0 si l'on n'est plus sur secteur, et garde sinon.
  void Promise.all([readAcPower(), readPmset()]).then(([onAc, pm]) => {
    sleep.setPower(onAc);
    sleep.setLidKnown(pm.disabled, pm.sleepMin);
  });
  const powerTimer = setInterval(watchPower, POWER_POLL_MS);
  powerTimer.unref?.();
  hub.startHeartbeat();

  // --- Renouvellement du certificat a chaud (A12, S3) ----------------------
  // Le daemon vit sous launchd des semaines durant, le certificat Let's Encrypt 90
  // jours. `ensureCertificate` n'etait appele qu'au demarrage : passe ~69 jours sans
  // redemarrage, tous les handshakes echouaient et rien ne le reemettait. Une fois par
  // jour, on rejoue `tailscale cert` a moins de `RENEW_BELOW_DAYS` de l'expiration et on
  // recharge le contexte TLS de chaque ecouteur SANS redemarrer ni couper les sockets.
  const tsDns = config.tsDns ?? '';
  const renewCertificate = (): void => {
    let fresh: TlsMaterial;
    try {
      fresh = ensureCertificate(tsDns);
    } catch (e) {
      const message = e instanceof CertificateError ? e.message : (e as Error).message;
      logger.warn('renouvellement du certificat en echec, on reessaiera demain', { err: message });
      return;
    }
    if (sameMaterial(fresh, tls)) {
      logger.debug('certificat verifie, pas de renouvellement necessaire');
      return;
    }
    tls = fresh;
    for (const [addr, app] of servers) {
      try {
        // Fastify type son serveur brut en `http.Server` ; le notre est un `https.Server`.
        (app.server as unknown as HttpsServer).setSecureContext({ key: fresh.key, cert: fresh.cert });
      } catch (e) {
        logger.warn('rechargement TLS en echec sur un ecouteur', { addr, err: (e as Error).message });
      }
    }
    const expires = certExpiresAt();
    updateRuntimeState({ certExpiresAt: expires });
    logger.info('certificat renouvele et recharge a chaud', { expiresAt: expires, listeners: servers.size });
  };
  const certTimer = setInterval(() => {
    if (tailnetCert) renewCertificate();
  }, CERT_CHECK_INTERVAL_MS);
  certTimer.unref?.();
  // Demarre en loopback seule : on retente le certificat Tailscale chaque minute, et on
  // journalise le premier echec puis un sur soixante (une ligne par heure).
  let certRetries = 0;
  const certRetryTimer = setInterval(() => {
    if (tailnetCert) return;
    const got = tryTailnetCert();
    if (!('tls' in got)) {
      certRetries++;
      if (certRetries % 60 === 0) logger.warn('certificat TLS Tailscale toujours indisponible, ecoute locale seule', { err: got.err });
      return;
    }
    tls = got.tls;
    tailnetCert = true;
    for (const [addr, app] of servers) {
      try {
        (app.server as unknown as HttpsServer).setSecureContext({ key: tls.key, cert: tls.cert });
      } catch (e) {
        logger.warn('rechargement TLS en echec sur un ecouteur', { addr, err: (e as Error).message });
      }
    }
    updateRuntimeState({ certExpiresAt: certExpiresAt() });
    logger.info('certificat TLS Tailscale disponible, ouverture des ecouteurs Tailscale', { tsDns: certTsDns });
    void reconcileBinds().then(watchTailnet);
  }, CERT_RETRY_MS);
  certRetryTimer.unref?.();

  // --- Reveil apres veille -----------------------------------------------

  let lastTick = Date.now();
  let wakeInFlight = false;
  /**
   * Un saut d'horloge n'est pas forcement un reveil.
   *
   * Le seuil valait 5 s : 5 secondes de famine de boucle d'evenements ou de
   * regroupement de minuteries par macOS suffisaient a declarer un reveil (43 des 733
   * dans le journal se trouvaient dans la bande 5 a 10 s). Chaque faux reveil cassait
   * l'IPC et detachait tous les tails. On monte le seuil a 30 s ET on demande son avis
   * a Kova : s'il repond a un `list-panes`, l'abonnement est vivant et il n'y a rien a
   * redemarrer. Les tails, eux, sont rouverts dans les deux cas : un watcher de fichier
   * mort apres une veille est invisible et ne se repare jamais tout seul.
   */
  const onClockJump = async (driftMs: number): Promise<void> => {
    if (wakeInFlight) return;
    wakeInFlight = true;
    try {
      let alive = false;
      if (ipc.state === 'up') {
        try {
          await ipc.listPanes();
          alive = true;
        } catch (e) {
          logger.info('sonde kova en echec apres un saut d horloge', { err: (e as Error).message });
        }
      }
      logger.info('saut d horloge', { driftMs, kovaVivant: alive });
      // Un tail detache n'est JAMAIS rouvert par personne d'autre : on le refait ici.
      tailer.detachAll();
      await hub.reattachAll(alive ? 'saut d horloge' : 'reveil');
      if (!alive) {
        // `restart`, pas `stop` puis `start` : l'etat passe par `reconnecting`, jamais par
        // `down`, sans quoi un simple reveil viderait la liste des panes de l'app.
        ipc.restart('reveil');
      }
      // Un ecouteur peut avoir ete cree par la reconciliation des adresses avec un
      // ancien materiel TLS : le reveil est aussi un bon moment pour verifier le certificat.
      renewCertificate();
    } finally {
      wakeInFlight = false;
    }
  };
  const clockTimer = setInterval(() => {
    const now = Date.now();
    const drift = now - lastTick - CLOCK_TICK_MS;
    lastTick = now;
    if (drift < CLOCK_JUMP_MS) return;
    void onClockJump(drift);
  }, CLOCK_TICK_MS);
  clockTimer.unref?.();

  const shutdown = (signal: string): void => {
    logger.info('arret demande', { signal });
    clearInterval(bindTimer);
    clearInterval(powerTimer);
    clearInterval(clockTimer);
    clearInterval(certTimer);
    clearInterval(certRetryTimer);
    clearInterval(rawPurgeTimer);
    clearInterval(layoutTimer);
    clearInterval(askTimer);
    clearInterval(attentionTimer);
    hub.stopHeartbeat();
    stopPeerRefresh();
    detector.stop();
    slack.stop();
    notifier.stop();
    promptDetector.stop();
    sleep.stop();
    push.stop();
    counts.stop();
    tailer.detachAll();
    ipc.stop();
    clearRuntimeState();
    lock.release();
    void Promise.all([...servers.values()].map((s) => s.close())).finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  logger.info('kovalinkd demarre', { version: DAEMON_VERSION, binds: [...servers.keys()] });
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'run';
  switch (command) {
    case 'run':
      return run();
    case 'pair':
      return runPair();
    case 'install':
      installLaunchAgent();
      return;
    case 'uninstall':
      uninstallLaunchAgent();
      return;
    case 'status':
      runStatus();
      return;
    default:
      process.stdout.write('usage: kovalinkd [run|status|pair|install|uninstall]\n');
      process.exitCode = 1;
  }
}

void main().catch((e: unknown) => {
  logger.error('demarrage en echec', { err: (e as Error).message });
  process.exit(1);
});
