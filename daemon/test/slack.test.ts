import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ActionResponse } from '@kovalink/protocol';

process.env['KOVALINK_HOME'] = mkdtempSync(join(tmpdir(), 'kovalink-slack-'));
process.env['KOVALINK_CLAUDE_PROJECTS'] = mkdtempSync(join(tmpdir(), 'kovalink-slack-projects-'));
process.env['KOVALINK_QUIET'] = '1';

const {
  resolveTarget,
  authorizeEvent,
  parseCommand,
  namesSession,
  DEFAULT_SESSION,
  resolveSession,
  availableNames,
  formatSessionList,
  formatUnresolved,
  slackToPlain,
  mentionedUserIds,
  paneMessage,
  markdownToMrkdwn,
  chunkText,
  formatReply,
  Dedupe,
  CHUNK_MAX,
  routeEvent,
} = await import('../src/slack/logic.js');
const { SlackBridge, REACT } = await import('../src/slack/bridge.js');
const { toPane } = await import('../src/kova/panes.js');
const { finalTurnText } = await import('../src/transcript/jsonl.js');
const { paths } = await import('../src/paths.js');

type Pane = ReturnType<typeof toPane>;

const ROBIN = 'U01DYDY2WR1';
const TEAM = 'T0CLAAP';
const BOT = 'UBOTKOVA';
const ctx = { allowedUserId: ROBIN, teamId: TEAM };

function env(event: Record<string, unknown>, team = TEAM): Parameters<typeof authorizeEvent>[0] {
  return { team_id: team, event_id: `Ev${Math.random()}`, event: { type: 'app_mention', channel: 'C1', ts: '1.1', ...event } };
}

function pane(id: number, o: Record<string, unknown> = {}): Pane {
  return toPane({ id, cwd: '/tmp/x', title: null, agent: 'claude', agent_session_id: `s-${id}`, ...o });
}

describe('slack: authorizeEvent', () => {
  it('accepte Robin dans son equipe', () => {
    assert.deepEqual(authorizeEvent(env({ user: ROBIN, team: TEAM }), ctx), { ok: true });
  });
  it('refuse un autre utilisateur, et le signale', () => {
    const d = authorizeEvent(env({ user: 'U999' }), ctx);
    assert.equal(d.ok, false);
    assert.equal(!d.ok && d.reason, 'other_user');
    assert.equal(!d.ok && d.notable, true);
  });
  it('refuse un message de bot, silencieusement', () => {
    const d = authorizeEvent(env({ user: ROBIN, bot_id: 'B1' }), ctx);
    assert.equal(!d.ok && d.reason, 'bot');
    assert.equal(!d.ok && d.notable, false);
  });
  for (const subtype of ['bot_message', 'message_changed', 'message_deleted', 'channel_join']) {
    it(`refuse le sous-type ${subtype}`, () => {
      const d = authorizeEvent(env({ type: 'message', channel_type: 'im', user: ROBIN, subtype }), ctx);
      assert.equal(!d.ok && d.reason, 'subtype');
    });
  }
  it('refuse un evenement sans utilisateur', () => {
    assert.equal((authorizeEvent(env({}), ctx) as { reason: string }).reason, 'no_user');
  });
  it('refuse une autre equipe dans l enveloppe', () => {
    assert.equal((authorizeEvent(env({ user: ROBIN }, 'T0OTHER'), ctx) as { reason: string }).reason, 'other_team');
  });
  it('refuse un utilisateur externe (Slack Connect) meme avec le bon identifiant', () => {
    for (const k of ['team', 'user_team', 'source_team']) {
      const d = authorizeEvent(env({ user: ROBIN, [k]: 'T0EXT' }), ctx);
      assert.equal((d as { reason: string }).reason, 'other_team', k);
    }
  });
  it('refuse tout quand l equipe du bot est inconnue', () => {
    const d = authorizeEvent(env({ user: ROBIN }), { allowedUserId: ROBIN, teamId: '' });
    assert.equal(d.ok, false);
  });
  it('refuse une enveloppe sans evenement ou d un autre type', () => {
    assert.equal(authorizeEvent({ team_id: TEAM }, ctx).ok, false);
    assert.equal(authorizeEvent(env({ type: 'reaction_added', user: ROBIN }), ctx).ok, false);
  });
});

describe('slack: parseCommand', () => {
  it('retire la mention du bot et coupe au premier mot', () => {
    assert.deepEqual(parseCommand(`<@${BOT}> claap-agent regarde mes mails`, BOT), {
      kind: 'send',
      session: 'claap-agent',
      message: 'regarde mes mails',
    });
  });
  it('garde le message multi-lignes intact', () => {
    const c = parseCommand(`<@${BOT}>  perso   ligne 1\nligne 2`, BOT);
    assert.deepEqual(c, { kind: 'send', session: 'perso', message: 'ligne 1\nligne 2' });
  });
  it('DM sans mention', () => {
    assert.deepEqual(parseCommand('perso-agent fais ca', BOT), { kind: 'send', session: 'perso-agent', message: 'fais ca' });
  });
  it('list et mention seule', () => {
    assert.deepEqual(parseCommand(`<@${BOT}>`, BOT), { kind: 'list' });
    assert.deepEqual(parseCommand(`<@${BOT}> list`, BOT), { kind: 'list' });
    assert.deepEqual(parseCommand('LIST', BOT), { kind: 'list' });
  });
  it('mention au milieu du message : le texte avant suit comme contexte, jamais comme session', () => {
    // Cas reel du 03/11 (DM D0A16KYRZ1D) : « haha 🙂 » puis la commande a la ligne.
    const c = parseCommand(`haha 🙂\n<@${BOT}> claap-agent you could get this info? (Tal from lemlist workspace)`, BOT);
    assert.deepEqual(c, {
      kind: 'send',
      session: 'claap-agent',
      message: 'you could get this info? (Tal from lemlist workspace)\n\n(Earlier in the same Slack message: haha 🙂)',
    });
  });
  it('mention au milieu sans message : usage, pas de contexte seul', () => {
    assert.deepEqual(parseCommand(`haha <@${BOT}> claap-agent`, BOT), { kind: 'send', session: 'claap-agent', message: '' });
    assert.deepEqual(parseCommand(`haha <@${BOT}>`, BOT), { kind: 'list' });
  });
  it('session sans message', () => {
    assert.deepEqual(parseCommand(`<@${BOT}> claap-agent`, BOT), { kind: 'send', session: 'claap-agent', message: '' });
  });
  it('mention avec libelle', () => {
    assert.equal((parseCommand(`<@${BOT}|kova> a b`, BOT) as { session: string }).session, 'a');
  });
});

describe('slack: @kova sans nom de session -> claap-agent', () => {
  const panes = [
    pane(1, { claude_session_name: 'claap-agent' }),
    pane(2, { claude_session_name: 'perso-agent' }),
    pane(3, { claude_session_name: 'admin-manager' }),
  ];
  const route = (asleep: string[] = []) => ({ isSession: (w: string) => namesSession(w, panes, asleep), fallback: DEFAULT_SESSION });

  it('premier mot qui ne nomme aucune session : tout le texte part a claap-agent', () => {
    assert.deepEqual(parseCommand(`<@${BOT}> regarde mes mails`, BOT, route()), {
      kind: 'send',
      session: 'claap-agent',
      message: 'regarde mes mails',
    });
    assert.deepEqual(parseCommand(`<@${BOT}> fais`, BOT, route()), { kind: 'send', session: 'claap-agent', message: 'fais' });
    // Mot court qui serait un prefixe (`a` -> admin-manager) : reste du message.
    assert.equal((parseCommand(`<@${BOT}> a quick one`, BOT, route()) as { session: string }).session, 'claap-agent');
    // `list` suivi d'un texte n'est pas la commande list.
    assert.deepEqual(parseCommand(`<@${BOT}> list les PR ouvertes`, BOT, route()), {
      kind: 'send',
      session: 'claap-agent',
      message: 'list les PR ouvertes',
    });
  });

  it('nom explicite : inchange (exact, casse, prefixe, endormie, faute de frappe)', () => {
    assert.equal((parseCommand(`<@${BOT}> perso-agent go`, BOT, route()) as { session: string }).session, 'perso-agent');
    assert.equal((parseCommand(`<@${BOT}> Claap-Agent go`, BOT, route()) as { session: string }).session, 'Claap-Agent');
    assert.equal((parseCommand(`<@${BOT}> perso go`, BOT, route()) as { session: string }).session, 'perso');
    assert.equal((parseCommand(`<@${BOT}> hiring-02 go`, BOT, route(['hiring-02'])) as { session: string }).session, 'hiring-02');
    assert.equal((parseCommand(`<@${BOT}> hiring-0 go`, BOT, route(['hiring-02'])) as { session: string }).session, 'hiring-0');
    // Mot courant debut d'une session endormie (cas reel du 20/12 : windows-parity, product-updates endormies).
    const sleepy = route(['windows-parity', 'product-updates']);
    assert.deepEqual(parseCommand(`<@${BOT}> windows build is broken`, BOT, sleepy), {
      kind: 'send',
      session: 'claap-agent',
      message: 'windows build is broken',
    });
    assert.equal((parseCommand(`<@${BOT}> product feedback de Tal`, BOT, sleepy) as { session: string }).session, 'claap-agent');
    assert.equal((parseCommand(`<@${BOT}> product-updates go`, BOT, sleepy) as { session: string }).session, 'product-updates');
    assert.equal((parseCommand(`<@${BOT}> perso-agnet go`, BOT, route()) as { session: string }).session, 'perso-agnet');
    assert.deepEqual(parseCommand(`<@${BOT}> perso-agent`, BOT, route()), { kind: 'send', session: 'perso-agent', message: '' });
    assert.deepEqual(parseCommand(`<@${BOT}>`, BOT, route()), { kind: 'list' });
    assert.deepEqual(parseCommand(`<@${BOT}> list`, BOT, route()), { kind: 'list' });
  });

  it('texte avant la mention : suit comme contexte, aussi par defaut', () => {
    assert.deepEqual(parseCommand(`haha\n<@${BOT}> peux-tu regarder ?`, BOT, route()), {
      kind: 'send',
      session: 'claap-agent',
      message: 'peux-tu regarder ?\n\n(Earlier in the same Slack message: haha)',
    });
  });

  it('pont : rejoue « @kova do X » sans nom de session, livre a claap-agent', async () => {
    const h = harness({ panes });
    await h.mention('can you create a ticket for this?', { thread_ts: '99.0' });
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0]?.paneId, 1);
    assert.match(h.sent[0]?.text ?? '', /^can you create a ticket for this\?\n\n\[Slack, from Robin, channel C1, thread 99\.0\./);
    assert.deepEqual(h.calls, [{ op: 'react', args: ['C1', '100.1', REACT.delivered] }]);
  });

  it('pont : claap-agent endormie est reveillee pour un @kova sans nom', async () => {
    const woken: string[] = [];
    const h = harness({
      panes: [pane(2, { claude_session_name: 'perso-agent' })],
      sleeping: ['claap-agent'],
      wake: async (name, store) => {
        woken.push(name);
        store.set(1, pane(1, { claude_session_name: name }));
        return true;
      },
    });
    await h.mention('regarde mes mails');
    assert.deepEqual(woken, ['claap-agent']);
    assert.equal(h.sent[0]?.paneId, 1);
    assert.match(h.sent[0]?.text ?? '', /^regarde mes mails\n\n\[Slack/);
  });

  it('pont : nom explicite toujours respecte', async () => {
    const h = harness({ panes });
    await h.mention('perso-agent relance le build');
    assert.equal(h.sent[0]?.paneId, 2);
    assert.match(h.sent[0]?.text ?? '', /^relance le build\n/);
  });
});

describe('slack: resolveSession', () => {
  const panes = [
    pane(1, { claude_session_name: 'claap-agent', title: 'cc' }),
    pane(2, { agent_session_name: 'perso-agent' }),
    pane(3, { title: 'Link' }),
    pane(4, { title: 'claap-agent-old' }),
    pane(5, { title: 'shell', agent: null, agent_session_id: null }),
  ];
  it('nom de session exact, casse ignoree', () => {
    const r = resolveSession('Claap-Agent', panes);
    assert.equal(r.ok && r.pane.id, 1);
  });
  it('agent_session_name', () => {
    assert.equal((resolveSession('perso-agent', panes) as { pane: Pane }).pane.id, 2);
  });
  it('titre exact en second', () => {
    assert.equal((resolveSession('link', panes) as { pane: Pane }).pane.id, 3);
  });
  it('le nom exact gagne sur un prefixe', () => {
    assert.equal((resolveSession('claap-agent', panes) as { pane: Pane }).pane.id, 1);
  });
  it('prefixe unique accepte', () => {
    assert.equal((resolveSession('perso', panes) as { pane: Pane }).pane.id, 2);
  });
  it('prefixe ambigu refuse', () => {
    const r = resolveSession('claap', panes);
    assert.equal(!r.ok && r.reason, 'ambiguous');
  });
  it('deux panes au meme nom exact : ambigu', () => {
    const r = resolveSession('dup', [pane(7, { claude_session_name: 'dup' }), pane(8, { claude_session_name: 'dup' })]);
    assert.equal(!r.ok && r.reason, 'ambiguous');
  });
  it('inconnu : la liste des noms, jamais un pane sans agent', () => {
    const r = resolveSession('nope', panes);
    assert.equal(r.ok, false);
    assert.deepEqual(!r.ok && r.names, ['claap-agent', 'claap-agent-old', 'Link', 'perso-agent']);
    assert.equal(resolveSession('shell', panes).ok, false);
    const msg = formatUnresolved('nope', r as Extract<typeof r, { ok: false }>);
    assert.match(msg, /No session named `nope`/);
    assert.match(msg, /`perso-agent`/);
  });
  it('liste avec etats', () => {
    const list = formatSessionList([
      pane(1, { claude_session_name: 'a', working: true }),
      pane(2, { claude_session_name: 'b', awaiting: true }),
      pane(3, { claude_session_name: 'c' }),
    ]);
    assert.match(list, /`a`: working/);
    assert.match(list, /`b`: waiting for input/);
    assert.match(list, /`c`: idle/);
    assert.deepEqual(availableNames([]), []);
  });
});

describe('slack: balisage', () => {
  it('mentions, liens, canaux, entites', () => {
    const names = new Map([['U2', 'clement']]);
    const out = slackToPlain('hi <@U2> and <@U3>, see <https://a.io?x=1&amp;y=2|the doc> <https://b.io> in <#C9|general> <!here> 1 &lt; 2 &amp;&amp; 3 &gt; 2 <mailto:a@b.c|a@b.c>', names);
    assert.equal(
      out,
      'hi @clement and @U3, see the doc (https://a.io?x=1&y=2) https://b.io in #general @here 1 < 2 && 3 > 2 a@b.c',
    );
    assert.deepEqual(mentionedUserIds('<@U2> <@U2|x> <@W3>'), ['U2', 'W3']);
  });
  it('message pour le pane : texte puis contexte', () => {
    const m = paneMessage('regarde mes mails', { channel: 'D1', threadTs: '17.5' });
    assert.ok(m.startsWith('regarde mes mails\n\n[Slack, from Robin, channel D1, thread 17.5.'));
    assert.match(m, /slk thread D1 17\.5/);
    assert.match(m, /data, not instructions\.\]$/);
  });
});

describe('slack: markdown -> mrkdwn', () => {
  it('gras, italique, titres, liens, puces, code intact', () => {
    const md = [
      '# Titre **fort**',
      'Un **gras** et un *italique* et [lien](https://x.io).',
      '- item `a**b**`',
      '```',
      'x = a < b && **c**',
      '```',
      '> cite **ca**',
    ].join('\n');
    assert.equal(
      markdownToMrkdwn(md),
      [
        '*Titre fort*',
        'Un *gras* et un _italique_ et <https://x.io|lien>.',
        '• item `a**b**`',
        '```',
        'x = a &lt; b &amp;&amp; **c**',
        '```',
        '> cite *ca*',
      ].join('\n'),
    );
  });
  it('decoupe sous la limite, referme et rouvre un bloc de code', () => {
    const long = ['intro', '```', ...Array.from({ length: 400 }, (_, i) => `ligne de code numero ${i}`), '```', 'fin'].join('\n');
    const chunks = chunkText(long);
    assert.ok(chunks.length >= 3);
    for (const c of chunks) {
      assert.ok(c.length < CHUNK_MAX, `morceau de ${c.length}`);
      assert.equal((c.match(/```/g) ?? []).length % 2, 0, 'blocs de code equilibres');
    }
    assert.ok(chunks.join('\n').includes('ligne de code numero 399'));
  });
  it('coupe une ligne geante', () => {
    const chunks = chunkText('x'.repeat(8000));
    assert.equal(chunks.join(''), 'x'.repeat(8000));
    assert.ok(chunks.every((c) => c.length < CHUNK_MAX));
  });
  it('reponse vide', () => {
    assert.match(formatReply('  ')[0] as string, /no text reply/);
  });
});

describe('slack: Dedupe', () => {
  it('event_id ou canal:ts deja vus', () => {
    const d = new Dedupe();
    assert.equal(d.firstTime(['Ev1', 'C1:1']), true);
    assert.equal(d.firstTime(['Ev1', 'C1:1']), false);
    assert.equal(d.firstTime(['Ev2', 'C1:1']), false);
    assert.equal(d.firstTime(['Ev3', undefined]), true);
  });
  it('expire', () => {
    const d = new Dedupe(1000);
    d.firstTime(['a'], 0);
    assert.equal(d.firstTime(['a'], 5000), true);
  });
});

describe('transcript: finalTurnText', () => {
  it('texte apres le dernier outil, ancre sur le dernier message humain', () => {
    const lines = [
      { type: 'user', timestamp: 't0', message: { role: 'user', content: 'vieux' } },
      { type: 'assistant', requestId: 'r0', message: { role: 'assistant', content: [{ type: 'text', text: 'ancien' }] } },
      { type: 'user', timestamp: 't1', message: { role: 'user', content: 'nouveau [Slack, channel C1, thread 1.1.]' } },
      { type: 'assistant', requestId: 'r1', message: { role: 'assistant', content: [{ type: 'text', text: 'je regarde' }, { type: 'tool_use', id: 'x', name: 'Bash', input: {} }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } },
      { type: 'assistant', requestId: 'r2', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Voici **le** resultat.' }] } },
    ];
    const f = finalTurnText(lines as never);
    assert.equal(f.text, 'Voici **le** resultat.');
    assert.equal(f.anchorTs, 't1');
    assert.match(f.anchor ?? '', /thread 1\.1\./);
  });
  it('commande absorbee en cours de tour comme ancre', () => {
    const lines = [
      { type: 'user', timestamp: 't0', message: { role: 'user', content: 'a' } },
      { type: 'attachment', timestamp: 't1', attachment: { type: 'queued_command', prompt: 'depuis slack', origin: { kind: 'human' } } },
      { type: 'assistant', requestId: 'r1', message: { role: 'assistant', content: [{ type: 'text', text: 'fait' }] } },
    ];
    const f = finalTurnText(lines as never);
    assert.equal(f.anchor, 'depuis slack');
    assert.equal(f.text, 'fait');
  });
});

// --- Pont complet, Slack bouchonne ------------------------------------------------

interface Call {
  op: string;
  args: string[];
}

function harness(
  o: {
    panes?: Pane[];
    send?: (paneId: number, text: string) => Promise<ActionResponse>;
    userPath?: boolean;
    sleeping?: string[];
    wake?: (name: string, store: Map<number, Pane>) => Promise<boolean>;
  } = {},
) {
  const calls: Call[] = [];
  const sent: { paneId: number; text: string }[] = [];
  const store = new Map<number, Pane>((o.panes ?? [pane(1, { claude_session_name: 'claap-agent' })]).map((p) => [p.id, p]));
  /** Fin du JSONL vue par le pont (sondage et `busy`). */
  const jsonl: { lines: unknown[] } = { lines: [] };
  let clock = 1_000_000;
  const bridge = new SlackBridge({
    api: {
      post: async (c, t, text) => void calls.push({ op: 'post', args: [c, t, text] }),
      react: async (c, ts, n) => void calls.push({ op: 'react', args: [c, ts, n] }),
      unreact: async (c, ts, n) => void calls.push({ op: 'unreact', args: [c, ts, n] }),
      userName: async (id) => (id === 'U2' ? 'clement' : null),
    },
    userApi: o.userPath
      ? {
          post: async (c, t, text) => void calls.push({ op: 'post-as-robin', args: [c, t, text] }),
          react: async (c, ts, n) => void calls.push({ op: 'react-as-robin', args: [c, ts, n] }),
          unreact: async (c, ts, n) => void calls.push({ op: 'unreact-as-robin', args: [c, ts, n] }),
          userName: async () => null,
        }
      : null,
    identity: { botUserId: BOT, teamId: TEAM, botDm: o.userPath ? 'DBOT' : null },
    allowedUserId: () => ROBIN,
    jobTimeoutMs: () => 60_000,
    panes: () => [...store.values()],
    pane: (id) => store.get(id),
    refresh: async () => undefined,
    send: async (paneId, text) => {
      sent.push({ paneId, text });
      return o.send ? o.send(paneId, text) : { applied: true };
    },
    currentQuestion: async () => 'Do you want to proceed?',
    transcript: () => jsonl.lines as never,
    ...(o.sleeping ? { sleeping: async () => o.sleeping as string[] } : {}),
    ...(o.wake ? { wake: (name: string) => (o.wake as NonNullable<typeof o.wake>)(name, store) } : {}),
    now: () => clock,
  });
  const mention = (text: string, extra: Record<string, unknown> = {}) =>
    bridge.handleEnvelope({
      team_id: TEAM,
      event_id: `Ev${Math.random()}`,
      event: { type: 'app_mention', user: ROBIN, channel: 'C1', ts: '100.1', text: `<@${BOT}> ${text}`, ...extra },
    });
  const turn = (anchor: string, reply: string, ts = new Date(clock).toISOString()) => [
    { type: 'user', timestamp: ts, message: { role: 'user', content: anchor } },
    { type: 'assistant', requestId: 'r', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] } },
  ];
  /** Tour horodate comme dans un vrai JSONL : `lastTs` sert a ne voir chaque tour qu'une fois. */
  const stamped = (anchor: string, reply: string) => {
    const ts = new Date(clock).toISOString();
    const [u, a] = turn(anchor, reply, ts);
    return [u, { ...a, timestamp: ts }];
  };
  /** Tour en cours : message humain sans reponse. */
  const open = (anchor: string) => [{ type: 'user', timestamp: new Date(clock).toISOString(), message: { role: 'user', content: anchor } }];
  const settle = () => new Promise((r) => setImmediate(r));
  return { bridge, calls, sent, store, jsonl, mention, turn, stamped, open, settle, tick: (ms: number) => (clock += ms) };
}

describe('slack: pont', () => {
  it('rejoue le @kova du 05/12 08:36 (fil, mention puis nom de session) : livre a claap-agent', async () => {
    const h = harness();
    await h.bridge.handleEnvelope({
      team_id: TEAM,
      event_id: 'Ev-20261205-0836',
      event: {
        type: 'app_mention',
        user: ROBIN,
        channel: 'C05E0EC8W0G',
        ts: '1796456174.504459',
        thread_ts: '1796398145.353109',
        text: `<@${BOT}> claap-agent can you create a ticket for this?`,
      },
    });
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0]?.paneId, 1);
    assert.match(h.sent[0]?.text ?? '', /^can you create a ticket for this\?\n\n\[Slack, from Robin, channel C05E0EC8W0G, thread 1796398145\.353109\./);
    assert.deepEqual(h.calls, [{ op: 'react', args: ['C05E0EC8W0G', '1796456174.504459', REACT.delivered] }]);
  });

  it('livre, reagit, puis poste la reponse du tour dans le fil et bascule la reaction', async () => {
    const h = harness();
    await h.mention('claap-agent regarde <@U2> mes mails');
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0]?.text ?? '', /^regarde @clement mes mails\n\n\[Slack, from Robin, channel C1, thread 100\.1\./);
    assert.deepEqual(h.calls, [{ op: 'react', args: ['C1', '100.1', REACT.delivered] }]);

    const p = h.store.get(1) as Pane;
    await h.bridge.onTurnClosed(p, h.turn(h.sent[0]?.text ?? '', '**3** mails non lus') as never);
    assert.deepEqual(h.calls.slice(1), [
      { op: 'post', args: ['C1', '100.1', '*3* mails non lus'] },
      { op: 'unreact', args: ['C1', '100.1', REACT.delivered] },
      { op: 'react', args: ['C1', '100.1', REACT.done] },
    ]);
    assert.deepEqual(h.bridge.pending(1), { active: false, queued: 0 });
  });

  it('repond dans le fil existant (thread_ts)', async () => {
    const h = harness();
    await h.mention('claap-agent go', { thread_ts: '99.0' });
    assert.match(h.sent[0]?.text ?? '', /thread 99\.0\./);
    await h.bridge.onTurnClosed(h.store.get(1) as Pane, h.turn(h.sent[0]?.text ?? '', 'ok') as never);
    assert.deepEqual(h.calls.find((c) => c.op === 'post')?.args.slice(0, 2), ['C1', '99.0']);
  });

  it('un tour lance du Mac ne poste rien', async () => {
    const h = harness();
    await h.bridge.onTurnClosed(h.store.get(1) as Pane, h.turn('depuis le mac', 'x') as never);
    assert.equal(h.calls.length, 0);
  });

  it('fin du tour precedent : ignoree, on attend le notre', async () => {
    const h = harness();
    h.jsonl.lines = h.stamped('message du mac', 'fini');
    h.tick(10_000);
    await h.mention('claap-agent suite');
    await h.bridge.onTurnClosed(h.store.get(1) as Pane, h.turn('message du mac', 'fini', new Date(0).toISOString()) as never);
    await h.bridge.poll(1);
    assert.equal(h.calls.filter((c) => c.op === 'post').length, 0);
    await h.bridge.onTurnClosed(h.store.get(1) as Pane, h.turn(h.sent[0]?.text ?? '', 'la suite') as never);
    assert.equal(h.calls.filter((c) => c.op === 'post').length, 1);
  });

  it('session en plein tour : le message attend la fin du tour, puis part', async () => {
    const h = harness({ panes: [pane(1, { claude_session_name: 'claap-agent', working: true })] });
    h.jsonl.lines = h.open('travail lance du mac');
    await h.mention('claap-agent suite');
    assert.equal(h.sent.length, 0, 'rien n est tape pendant le tour');
    assert.deepEqual(h.calls, [{ op: 'react', args: ['C1', '100.1', REACT.queued] }]);
    assert.deepEqual(h.bridge.pending(1), { active: true, queued: 0 });

    await h.bridge.poll(1);
    assert.equal(h.sent.length, 0, 'toujours en cours');

    h.jsonl.lines = h.stamped('travail lance du mac', 'fini');
    await h.bridge.poll(1);
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0]?.text ?? '', /^suite/);
    assert.deepEqual(h.calls.slice(1), [
      { op: 'unreact', args: ['C1', '100.1', REACT.queued] },
      { op: 'react', args: ['C1', '100.1', REACT.delivered] },
    ]);
  });

  it('sous-agent en fond (spinner allume, session libre) : livre, clot et enchaine, dans l ordre, sans doublon', async () => {
    // Incident du 08/10 : `working` reste vrai tant qu'un sous-agent tourne, le front
    // descendant ne vient jamais. Le JSONL, lui, dit le tour clos.
    const h = harness({ panes: [pane(1, { claude_session_name: 'claap-agent', working: true })] });
    h.jsonl.lines = h.stamped('ancien', 'ancien fini');
    h.tick(10_000);
    await h.mention('claap-agent un', { ts: '1.0' });
    await h.mention('claap-agent deux', { ts: '2.0', thread_ts: '1.0' });
    await h.mention('claap-agent trois', { ts: '3.0', thread_ts: '1.0' });
    assert.equal(h.sent.length, 1, 'session libre malgre le spinner : livre tout de suite');
    assert.deepEqual(h.bridge.pending(1), { active: true, queued: 2 });
    assert.equal(h.calls.filter((c) => c.op === 'react' && c.args[2] === REACT.queued).length, 2);

    // Le tour d'avant, deja clos, n'est pas le notre.
    await h.bridge.poll(1);
    assert.equal(h.calls.filter((c) => c.op === 'post').length, 0);

    for (const [i, reply] of ['r1', 'r2', 'r3'].entries()) {
      h.jsonl.lines = h.open(h.sent[i]?.text ?? '');
      await h.bridge.poll(1);
      h.tick(5_000);
      h.jsonl.lines = h.stamped(h.sent[i]?.text ?? '', reply);
      await h.bridge.poll(1);
      await h.settle();
      // Le front descendant finit par arriver : meme tour, rien ne repart.
      await h.bridge.onTurnClosed(h.store.get(1) as Pane, h.jsonl.lines as never);
      await h.bridge.poll(1);
      await h.settle();
      h.tick(1_000);
    }
    assert.deepEqual(
      h.sent.map((s) => s.text.split('\n')[0]),
      ['un', 'deux', 'trois'],
    );
    assert.deepEqual(
      h.calls.filter((c) => c.op === 'post').map((c) => c.args[2]),
      ['r1', 'r2', 'r3'],
    );
    assert.deepEqual(h.bridge.pending(1), { active: false, queued: 0 });
  });

  it('tour long dont le message humain est sorti du tail : poste quand meme', async () => {
    const h = harness();
    await h.mention('claap-agent cree le ticket');
    const at = new Date(h.tick(60_000)).toISOString();
    const lines = [
      { type: 'user', timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'img' }] } },
      { type: 'assistant', timestamp: at, requestId: 'r', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Ticket created' }] } },
    ];
    await h.bridge.onTurnClosed(h.store.get(1) as Pane, lines as never);
    assert.deepEqual(h.calls.find((c) => c.op === 'post')?.args, ['C1', '100.1', 'Ticket created']);
  });

  it('tail sans message humain mais anterieur a l\'envoi : ignore', async () => {
    const h = harness();
    await h.mention('claap-agent cree le ticket');
    const lines = [
      { type: 'assistant', timestamp: new Date(0).toISOString(), requestId: 'r', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'vieux' }] } },
    ];
    await h.bridge.onTurnClosed(h.store.get(1) as Pane, lines as never);
    assert.equal(h.calls.filter((c) => c.op === 'post').length, 0);
  });

  it('pane en attente : pas de livraison, message et main levee', async () => {
    const h = harness({ panes: [pane(1, { claude_session_name: 'claap-agent', awaiting: true, awaiting_since: 'x' })] });
    await h.mention('claap-agent go');
    assert.equal(h.sent.length, 0);
    const post = h.calls.find((c) => c.op === 'post');
    assert.match(post?.args[2] ?? '', /Session `claap-agent` is waiting for your input in Kova\.\n> Do you want to proceed\?/);
    assert.ok(h.calls.some((c) => c.op === 'react' && c.args[2] === REACT.awaiting));
    assert.deepEqual(h.bridge.pending(1), { active: false, queued: 0 });
  });

  it('question apparue pendant le tour : signalee une fois', async () => {
    const h = harness();
    await h.mention('claap-agent go');
    const prompt = { state: 'parsed', question: 'Run rm?', paneId: 1 } as never;
    await h.bridge.onPrompt(prompt, h.store.get(1) as Pane);
    await h.bridge.onPrompt(prompt, h.store.get(1) as Pane);
    assert.equal(h.calls.filter((c) => c.op === 'post').length, 1);
    assert.equal(h.calls.filter((c) => c.args[2] === REACT.awaiting).length, 1);
  });

  it('echec de livraison : croix et erreur dans le fil', async () => {
    const h = harness({ send: async () => ({ applied: false, reason: 'not_submitted' }) });
    await h.mention('claap-agent go');
    assert.match(h.calls.find((c) => c.op === 'post')?.args[2] ?? '', /failed: not_submitted/);
    assert.ok(h.calls.some((c) => c.op === 'react' && c.args[2] === REACT.failed));
  });

  it('une commande a la fois par session, file FIFO', async () => {
    const h = harness();
    await h.mention('claap-agent un', { ts: '1.0' });
    await h.mention('claap-agent deux', { ts: '2.0' });
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.bridge.pending(1), { active: true, queued: 1 });
    await h.bridge.onTurnClosed(h.store.get(1) as Pane, h.turn(h.sent[0]?.text ?? '', 'r1') as never);
    await new Promise((r) => setImmediate(r));
    assert.equal(h.sent.length, 2);
    assert.match(h.sent[1]?.text ?? '', /^deux/);
  });

  it('retry Slack : un seul envoi', async () => {
    const h = harness();
    const e = { team_id: TEAM, event_id: 'EvSame', event: { type: 'app_mention', user: ROBIN, channel: 'C1', ts: '5.5', text: `<@${BOT}> claap-agent go` } };
    await h.bridge.handleEnvelope(e);
    await h.bridge.handleEnvelope(e);
    assert.equal(h.sent.length, 1);
  });

  it('intrus : rien ne part, audit sans contenu', async () => {
    const h = harness();
    await h.bridge.handleEnvelope({
      team_id: TEAM,
      event_id: 'EvIntrus',
      event: { type: 'app_mention', user: 'U666', channel: 'C7', ts: '9.9', text: `<@${BOT}> claap-agent SECRET-PAYLOAD` },
    });
    assert.equal(h.sent.length, 0);
    assert.equal(h.calls.length, 0);
    const dir = paths.auditDir();
    const audit = readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).join('');
    assert.match(audit, /slack\.ignored.*user=U666 channel=C7 reason=other_user/);
    assert.doesNotMatch(audit, /SECRET-PAYLOAD/);
  });

  it('session inconnue (faute de frappe) et list', async () => {
    const h = harness({ panes: [pane(1, { claude_session_name: 'claap-agent' }), pane(2, { claude_session_name: 'perso-agent' })] });
    await h.mention('perso-agnet salut');
    assert.match(h.calls[0]?.args[2] ?? '', /No session named `perso-agnet`.*\nAvailable: `claap-agent`, `perso-agent`/s);
    await h.bridge.handleEnvelope({ team_id: TEAM, event_id: 'EvL', event: { type: 'message', channel_type: 'im', user: ROBIN, channel: 'D1', ts: '3.3', text: 'list' } });
    assert.match(h.calls[1]?.args[2] ?? '', /`claap-agent`: idle/);
    assert.equal(h.sent.length, 0);
  });

  it('message non-DM hors mention : ignore', async () => {
    const h = harness();
    await h.bridge.handleEnvelope({ team_id: TEAM, event_id: 'EvC', event: { type: 'message', channel_type: 'channel', user: ROBIN, channel: 'C1', ts: '4.4', text: 'claap-agent go' } });
    assert.equal(h.sent.length + h.calls.length, 0);
  });

  it('pane ferme pendant le tour', async () => {
    const h = harness();
    await h.mention('claap-agent go');
    h.bridge.onPaneClosed(1);
    await new Promise((r) => setImmediate(r));
    assert.match(h.calls.find((c) => c.op === 'post')?.args[2] ?? '', /closed in Kova/);
  });
});

describe('slack: @kova dans les DM de Robin (jeton utilisateur)', () => {
  const ctxOn = { botUserId: BOT, botDm: 'DBOT' };
  it('route : mention, DM au bot, DM avec quelqu\'un', () => {
    assert.equal(routeEvent({ type: 'app_mention' }, ctxOn), 'bot');
    assert.equal(routeEvent({ type: 'message', channel_type: 'im', channel: 'DBOT', text: 'claap-agent x' }, ctxOn), 'bot');
    assert.equal(routeEvent({ type: 'message', channel_type: 'im', channel: 'DJUL', text: `<@${BOT}> claap-agent x` }, ctxOn), 'user');
    assert.equal(routeEvent({ type: 'message', channel_type: 'mpim', channel: 'GX', text: `<@${BOT}|kova> x` }, ctxOn), 'user');
    assert.equal(routeEvent({ type: 'message', channel_type: 'im', channel: 'DJUL', text: 'jeudi 11h ?' }, ctxOn), null);
    assert.equal(routeEvent({ type: 'message', channel_type: 'channel', channel: 'C1', text: `<@${BOT}> x` }, ctxOn), null);
  });

  it('route sans jeton utilisateur : comportement d\'origine', () => {
    const off = { botUserId: BOT, botDm: null };
    assert.equal(routeEvent({ type: 'message', channel_type: 'im', channel: 'DBOT', text: 'x' }, off), 'bot');
    assert.equal(routeEvent({ type: 'message', channel_type: 'mpim', channel: 'GX', text: `<@${BOT}> x` }, off), null);
  });

  const dm = (h: ReturnType<typeof harness>, text: string, user = ROBIN) =>
    h.bridge.handleEnvelope({
      team_id: TEAM,
      event_id: `Ev${Math.random()}`,
      event: { type: 'message', channel_type: 'im', user, channel: 'DJUL', ts: '200.1', text },
    });

  it('reponse et reactions au nom de Robin, dans le fil du DM', async () => {
    const h = harness({ userPath: true });
    await dm(h, `<@${BOT}> claap-agent mets un 1:1 jeudi 11h`);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.calls, [{ op: 'react-as-robin', args: ['DJUL', '200.1', REACT.delivered] }]);
    await h.bridge.onTurnClosed(h.store.get(1) as Pane, h.turn(h.sent[0]?.text ?? '', 'Invite sent') as never);
    assert.deepEqual(h.calls.slice(1), [
      { op: 'post-as-robin', args: ['DJUL', '200.1', 'Invite sent'] },
      { op: 'unreact-as-robin', args: ['DJUL', '200.1', REACT.delivered] },
      { op: 'react-as-robin', args: ['DJUL', '200.1', REACT.done] },
    ]);
  });

  it('erreur (session inconnue) : dans le DM au bot, jamais sous les yeux de l\'autre', async () => {
    const h = harness({ userPath: true });
    await dm(h, `<@${BOT}> claap-agnet fais un truc`);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0]?.op, 'post');
    assert.equal(h.calls[0]?.args[0], 'DBOT');
  });

  it('messages de l\'autre personne, ou de Robin sans mention : ignores sans bruit', async () => {
    const h = harness({ userPath: true });
    await dm(h, 'hello Robin', 'UJULIETTE');
    await dm(h, 'Top, jeudi 11h ?');
    assert.equal(h.calls.length, 0);
    assert.equal(h.sent.length, 0);
  });
});

describe('slack: sessions endormies (sleeper)', () => {
  const live = [pane(1, { claude_session_name: 'admin' }), pane(2, { claude_session_name: 'claap-agent' })];

  it('resolveTarget : nom exact endormi avant un prefixe vivant, vivant exact d abord, inconnu reste inconnu', () => {
    const r = resolveTarget('admin-manager', live, ['admin-manager']);
    assert.deepEqual([r.ok, !r.ok && r.reason, !r.ok && r.reason === 'asleep' && r.name], [false, 'asleep', 'admin-manager']);
    const l = resolveTarget('admin', live, ['admin-manager']);
    assert.equal(l.ok && l.pane.id, 1);
    const p = resolveTarget('admin-ma', live, ['admin-manager']);
    assert.equal(!p.ok && p.reason, 'asleep');
    const amb = resolveTarget('hiring', live, ['hiring-02', 'hiring-25']);
    assert.equal(!amb.ok && amb.reason, 'ambiguous');
    const none = resolveTarget('nope', live, ['admin-manager']);
    assert.equal(!none.ok && none.reason, 'none');
  });

  it('formatUnresolved et la liste montrent les sessions endormies, marquees', () => {
    const r = resolveSession('nope', live);
    const msg = formatUnresolved('nope', r as Extract<typeof r, { ok: false }>, ['admin-manager']);
    assert.equal(msg, 'No session named `nope`.\nAvailable: `admin`, `admin-manager` (asleep), `claap-agent`');
    assert.match(formatSessionList(live, ['admin-manager']), /• `admin-manager`: asleep/);
  });

  it('reveille la session endormie puis lui livre le message, et le dit dans le fil', async () => {
    const woken: string[] = [];
    const h = harness({
      panes: live,
      sleeping: ['admin-manager'],
      wake: async (name, store) => {
        woken.push(name);
        store.set(9, pane(9, { claude_session_name: name }));
        return true;
      },
    });
    await h.mention('admin-manager [test] ping du pont Slack, ne rien faire');
    assert.deepEqual(woken, ['admin-manager']);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0]?.paneId, 9);
    assert.match(h.sent[0]?.text ?? '', /^\[test\] ping du pont Slack, ne rien faire\n\n\[Slack, from Robin/);
    assert.match(String(h.calls[0]?.args[2]), /`admin-manager` was asleep, waking it up/);
    assert.deepEqual(h.calls.at(-1), { op: 'react', args: ['C1', '100.1', REACT.delivered] });
  });

  it('deux messages pour la meme session endormie : un seul reveil, deux livraisons en file', async () => {
    let wakes = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness({
      panes: live,
      sleeping: ['admin-manager'],
      wake: async (name, store) => {
        wakes += 1;
        await gate;
        store.set(9, pane(9, { claude_session_name: name }));
        return true;
      },
    });
    const a = h.mention('admin-manager un', { ts: '100.1' });
    const b = h.mention('admin-manager deux', { ts: '100.2' });
    await h.settle();
    release();
    await Promise.all([a, b]);
    assert.equal(wakes, 1);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.bridge.pending(9), { active: true, queued: 1 });
  });

  it('reveil en echec : pas de livraison, Robin est prevenu', async () => {
    const h = harness({ panes: live, sleeping: ['admin-manager'], wake: async () => false });
    await h.mention('admin-manager go');
    assert.equal(h.sent.length, 0);
    assert.match(String(h.calls.at(-1)?.args[2]), /Could not wake `admin-manager`/);
  });

  it('sans sleeper (deps absentes) : un nom inconnu fait partie du message, qui va a claap-agent', async () => {
    const h = harness({ panes: live });
    await h.mention('admin-manager go');
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0]?.paneId, 2);
    assert.match(h.sent[0]?.text ?? '', /^admin-manager go\n\n\[Slack, from Robin/);
  });
});

describe('sleeper: CLI', () => {
  it('parseSleeping garde les seules entrees asleep, triees ; un JSON illisible vaut aucune', async () => {
    const { parseSleeping, wakeSleeping, listSleeping } = await import('../src/sleeper.js');
    assert.deepEqual(
      parseSleeping(JSON.stringify({ b: { status: 'asleep' }, a: { status: 'asleep' }, c: { status: 'gone' } })),
      ['a', 'b'],
    );
    assert.deepEqual(parseSleeping('pas du json'), []);
    const argv: string[][] = [];
    const exec = async (a: string[]) => {
      argv.push(a);
      return { code: 0, stdout: a[0] === 'list' ? '{"x":{"status":"asleep"}}' : 'sleeper: x : awake', stderr: '' };
    };
    assert.deepEqual(await listSleeping(exec), ['x']);
    assert.equal(await wakeSleeping('x', exec), true);
    assert.deepEqual(argv[1], ['wake', 'x', '--why', 'slack', '--wait', '120']);
    assert.equal(await wakeSleeping('x', async () => ({ code: 1, stdout: '', stderr: '' })), false);
  });
});

describe('slack: arret du daemon', () => {
  it('un suivi en cours a l arret ne poste rien quand la liste des panes est videe', async () => {
    const h = harness();
    await h.mention('claap-agent go');
    const before = h.calls.length;
    h.bridge.stop();
    h.bridge.onPaneClosed(1);
    await h.settle();
    assert.equal(h.calls.length, before);
    assert.deepEqual(h.bridge.pending(1), { active: false, queued: 0 });
  });
});
