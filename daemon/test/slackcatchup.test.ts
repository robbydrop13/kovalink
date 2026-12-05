import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

process.env['KOVALINK_HOME'] = mkdtempSync(join(tmpdir(), 'kovalink-catchup-'));
process.env['KOVALINK_QUIET'] = '1';

const { runCatchUp, SeenStore, permalinkThreadTs, catchUpSince, searchQuery, matchToEnvelope, seenKey, tsToMs } = await import(
  '../src/slack/catchup.js'
);
const { SlackBridge, lateNote } = await import('../src/slack/bridge.js');
const { toPane } = await import('../src/kova/panes.js');
type SlackEnvelope = import('../src/slack/logic.js').SlackEnvelope;

const ROBIN = 'U01DYDY2WR1';
const TEAM = 'T01DY7V7M98';
const BOT = 'U0C5J7Q0WJC';
const CH = 'C05E0EC8W0G';
const THREAD = '1796398145.353109';
/** 05/12 08:36 Paris : le message perdu pendant la panne. */
const LOST = '1796456174.504459';
/** 05/12 08:38 : le message suivant, recu en direct apres la relance. */
const NEXT = '1796456294.028559';
const LINK = 'https://claapio.slack.com/archives';

type Match = Parameters<typeof matchToEnvelope>[0];
const match = (ts: string, text: string, o: Partial<Match> = {}): Match => ({
  ts,
  user: ROBIN,
  text,
  team: TEAM,
  channel: { id: CH },
  permalink: `${LINK}/${CH}/p${ts.replace('.', '')}?thread_ts=${THREAD}&cid=${CH}`,
  ...o,
});

function store(file: string | null, now: number) {
  return new SeenStore(file, () => now);
}

function bridgeHarness(seen: InstanceType<typeof SeenStore>) {
  const sent: string[] = [];
  const bridge = new SlackBridge({
    api: { post: async () => undefined, react: async () => undefined, unreact: async () => undefined, userName: async () => null },
    userApi: null,
    identity: { botUserId: BOT, teamId: TEAM, botDm: null },
    allowedUserId: () => ROBIN,
    jobTimeoutMs: () => 60_000,
    panes: () => [toPane({ id: 1, cwd: '/tmp/x', title: null, agent: 'claude', agent_session_id: 's-1', claude_session_name: 'claap-agent' })],
    pane: (id) => (id === 1 ? toPane({ id: 1, cwd: '/tmp/x', title: null, agent: 'claude', agent_session_id: 's-1', claude_session_name: 'claap-agent' }) : undefined),
    refresh: async () => undefined,
    send: async (_p, text) => {
      sent.push(text);
      return { applied: true };
    },
    currentQuestion: async () => null,
    transcript: () => [],
    seen,
  });
  return { bridge, sent };
}

describe('slack: rattrapage, logique', () => {
  it('lit le thread_ts dans le permalien, null hors fil', () => {
    assert.equal(permalinkThreadTs(`${LINK}/${CH}/p1796456174504459?thread_ts=${THREAD}&cid=${CH}`), THREAD);
    assert.equal(permalinkThreadTs(`${LINK}/${CH}/p1796456174504459`), null);
    assert.equal(permalinkThreadTs(undefined), null);
  });

  it('borne la fenetre a 24 h et jamais avant la mise en service', () => {
    const now = tsToMs(LOST) + 60_000;
    assert.equal(catchUpSince('1000.000000', now), ((now - 24 * 3600_000) / 1000).toFixed(6));
    assert.equal(catchUpSince('1796456000.000000', now), '1796456000.000000');
  });

  it('cherche les mentions du bot par Robin, deux jours en arriere', () => {
    assert.match(searchQuery(BOT, ROBIN, LOST), new RegExp(`^<@${BOT}> from:<@${ROBIN}> after:2026-12-0[23]$`));
  });

  it('canal -> app_mention avec le fil ; DM -> message im', () => {
    const ch = matchToEnvelope(match(LOST, `<@${BOT}> claap-agent go`), { teamId: TEAM, botDm: null });
    assert.equal(ch?.event?.type, 'app_mention');
    assert.equal(ch?.event?.thread_ts, THREAD);
    assert.equal(ch?.team_id, TEAM);
    const dm = matchToEnvelope(match('5.5', 'x', { channel: { id: 'D1', is_im: true }, permalink: `${LINK}/D1/p55` }), { teamId: TEAM, botDm: 'D1' });
    assert.equal(dm?.event?.type, 'message');
    assert.equal(dm?.event?.channel_type, 'im');
    assert.equal(dm?.event?.thread_ts, undefined);
  });
});

describe('slack: rattrapage, SeenStore', () => {
  it('premier demarrage : curseur a maintenant ; puis persiste les cles', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'seen-')), 'slack-seen.json');
    const now = tsToMs(LOST) + 3600_000;
    const s = store(file, now);
    assert.equal(s.floorTs, (now / 1000).toFixed(6));
    const later = ((now + 500) / 1000).toFixed(6);
    s.mark(seenKey(CH, later), later);
    const again = store(file, now + 1000);
    assert.equal(again.has(seenKey(CH, later)), true);
    assert.equal(again.lastTs, later);
    assert.equal(again.floorTs, (now / 1000).toFixed(6));
  });
});

describe('slack: rattrapage du 05/12 08:36', () => {
  /** Rattrapage en service depuis la veille ; panne de 08:35 a 08:45, 08:38 recu en direct. */
  const floorNow = tsToMs(LOST) - 12 * 3600_000;
  const now = tsToMs(LOST) + 9 * 60_000;

  const deps = (seen: InstanceType<typeof SeenStore>, handle: (e: SlackEnvelope) => Promise<void>, matches: Match[]) => ({
    botUserId: BOT,
    teamId: TEAM,
    robin: ROBIN,
    botDm: null,
    search: async () => ({ matches, pages: 1 }),
    history: async () => [],
    seen,
    handle,
    now: () => now,
  });

  it('livre le message perdu une fois, a claap-agent, dans son fil, avec son heure', async () => {
    const seen = new SeenStore(null, () => floorNow);
    const h = bridgeHarness(seen);
    // 08:38 deja traite en direct (et son tour clos) avant le rattrapage : ts plus recent
    // que le message perdu, qui doit pourtant etre rattrape.
    seen.mark(seenKey(CH, NEXT), NEXT);
    h.sent.push('08:38, delivered live');

    const matches = [match(NEXT, `<@${BOT}> claap-agent go`), match(LOST, `<@${BOT}> claap-agent can you create a ticket for this?`)];
    const handle = (env: SlackEnvelope) => h.bridge.handleEnvelope(env, { late: true });
    const res = await runCatchUp(deps(seen, handle, matches));
    assert.equal(res.found, 2);
    assert.equal(res.replayed, 1);
    assert.equal(h.sent.length, 2);
    assert.match(h.sent[1] ?? '', /^can you create a ticket for this\?\n\n\(Sent on Slack 05\/12 08:36 Paris time while the Kova bridge was down, delivered late\.\)/);
    assert.match(h.sent[1] ?? '', new RegExp(`channel ${CH}, thread ${THREAD.replace('.', '\\.')}\\.`));

    // Reconnexion du socket : rien de neuf.
    const again = await runCatchUp(deps(seen, handle, matches));
    assert.equal(again.replayed, 0);
    // Slack rejoue l'evenement apres coup : deja traite, pas de doublon.
    await h.bridge.handleEnvelope({
      team_id: TEAM,
      event_id: 'Ev-0836-retry',
      event: { type: 'app_mention', user: ROBIN, channel: CH, ts: LOST, thread_ts: THREAD, text: `<@${BOT}> claap-agent can you create a ticket for this?` },
    });
    assert.equal(h.sent.length, 2);
  });

  it('pas de doublon apres une relance du daemon (memoire sur disque)', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'seen-')), 'slack-seen.json');
    const first = bridgeHarness(new SeenStore(file, () => floorNow));
    const matches = [match(LOST, `<@${BOT}> claap-agent can you create a ticket for this?`)];
    await runCatchUp(deps(new SeenStore(file, () => now), (e: SlackEnvelope) => first.bridge.handleEnvelope(e, { late: true }), matches));
    assert.equal(first.sent.length, 1);
    const seen2 = new SeenStore(file, () => now + 60_000);
    const second = bridgeHarness(seen2);
    const res = await runCatchUp(deps(seen2, (e: SlackEnvelope) => second.bridge.handleEnvelope(e, { late: true }), matches));
    assert.equal(res.replayed, 0);
    assert.equal(second.sent.length, 0);
  });

  it('ignore ce qui precede la fenetre, les messages des autres, et survit a un scope manquant', async () => {
    const seen = new SeenStore(null, () => floorNow);
    const h = bridgeHarness(seen);
    const old = ((tsToMs(LOST) - 30 * 3600_000) / 1000).toFixed(6);
    const handle = (env: SlackEnvelope) => h.bridge.handleEnvelope(env, { late: true });
    const res = await runCatchUp(deps(seen, handle, [match(old, `<@${BOT}> claap-agent old`), match('1796456200.000001', `<@${BOT}> claap-agent x`, { user: 'U2' })]));
    assert.equal(res.found, 0);
    assert.equal(h.sent.length, 0);

    const failing = await runCatchUp({
      ...deps(seen, handle, []),
      search: async () => {
        throw Object.assign(new Error('missing'), { data: { error: 'missing_scope' } });
      },
      botDm: 'DBOT',
      history: async () => [{ type: 'message', user: ROBIN, ts: '1796456300.000100', text: 'claap-agent from the bot DM' }],
    });
    assert.deepEqual(failing.skipped, ['search:missing_scope']);
    assert.equal(failing.replayed, 1);
    assert.match(h.sent[0] ?? '', /^from the bot DM/);
  });

  it('lateNote donne l\'heure de Paris', () => {
    assert.equal(lateNote(LOST), '(Sent on Slack 05/12 08:36 Paris time while the Kova bridge was down, delivered late.)');
  });
});
