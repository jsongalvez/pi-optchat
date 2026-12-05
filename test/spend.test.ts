// Guards money and quota: a denied request never reaches the transport (zero requests), an unreadable or stale quota meter
// blocks instead of reading as zero, a run is stopped by its own service's quota only (another's never stops it, an unmapped
// provider or missing service blocks), caps count reserved room for running work, unpriced usage is counted as unknown, not free;
// and the watchdog marks silence once, fences past the deadline, ends attempts whose run is gone, and tells the owner once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { Board } from '../src/board/board.ts';
import { gatedRuntime, readQuota, Spend } from '../src/board/spend.ts';
import { DEFAULTS, type SwarmSettings } from '../src/board/settings.ts';
import { Watchdog } from '../src/board/watchdog.ts';
import type { Swarm } from '../src/board/swarm.ts';
import type { Children } from '../src/agents.ts';
import type { UsageEntry } from '../src/usage.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'spend-'));
const usage = (runId: string, total: number, tokens = 1000): UsageEntry => ({ date: new Date().toISOString(), role: 'subagent', model: 'm', runId,
  usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total } } });
function boardWith(dir = temp()) {
  const board = new Board(dir);
  board.do('lead', { type: 'authorize', id: 'a1', words: 'go', scope: 's', operations: ['research'], policy: 'v1' });
  board.do('lead', { type: 'create', task: { id: 't1', auth: 'a1', title: 'one', goal: 'g', capUsd: 1 } });
  board.do('lead', { type: 'create', task: { id: 't2', auth: 'a1', title: 'two', goal: 'g' } });
  return board;
}

test('a denied request never reaches the transport; an allowed one does', async () => {
  let requests = 0, deny: string | undefined = 'spend cap';
  const base = { streamSimple: () => { requests++; const s = createAssistantMessageEventStream(); s.end(); return s; }, completeSimple: async () => { requests++; return 'ok'; }, getModel: () => 'm' };
  const gated = gatedRuntime(base, () => deny);
  const stream = gated.streamSimple(), events: { type: string; error?: { errorMessage?: string } }[] = [];
  for await (const e of stream as AsyncIterable<{ type: string }>) events.push(e);
  assert.equal(requests, 0);
  assert.match(events[0].error?.errorMessage ?? '', /Swarm limit: spend cap/);
  await assert.rejects(() => gated.completeSimple(), /Swarm limit/);
  assert.equal(gated.getModel(), 'm');
  deny = undefined; gated.streamSimple(); await gated.completeSimple();
  assert.equal(requests, 2);
});

test('quota: unreadable or stale readings block; a high reading blocks; a fresh low one passes', () => {
  const dir = temp(), file = join(dir, 'q.json'), board = boardWith();
  const settings = (): SwarmSettings => ({ ...DEFAULTS, cloneRoot: dir, minFreeGb: 0, quotaCommand: `cat ${file}` });
  let now = Date.now();
  const spend = () => new Spend(() => board, () => [], settings, () => undefined, () => now);
  const claude = { provider: 'anthropic' };
  assert.equal(spend().check(undefined, claude)?.reason, 'meter_unreadable');
  writeFileSync(file, JSON.stringify({ ts: new Date(now - 3600_000).toISOString(), windows: { 'claude.five_hour': { percent: 10 } } }));
  assert.match(spend().check(undefined, claude)?.note ?? '', /60 minutes old/);
  writeFileSync(file, JSON.stringify({ ts: new Date(now).toISOString(), windows: { 'claude.five_hour': { percent: 95 }, 'claude.weekly': { percent: 7 } } }));
  assert.equal(spend().check(undefined, claude)?.reason, 'quota');
  writeFileSync(file, JSON.stringify({ ts: new Date(now).toISOString(), percent: 40 }));
  assert.equal(spend().check(undefined, claude), undefined);
  assert.equal(readQuota('echo not json'), undefined);
});

test('quota per service: a run stops at 90% of its own service only; an unmapped provider or missing service is unreadable', () => {
  const dir = temp(), file = join(dir, 'q.json'), board = boardWith(), now = Date.now();
  const spend = new Spend(() => board, () => [], () => ({ ...DEFAULTS, cloneRoot: dir, minFreeGb: 0, quotaCommand: `cat ${file}` }), () => undefined, () => now);
  writeFileSync(file, JSON.stringify({ ts: new Date(now).toISOString(), windows: { 'claude.five_hour': { percent: 90 }, 'claude.weekly': { percent: 10 }, 'go.monthly': { percent: 94 }, 'plus.weekly': { percent: 20 } } }));
  assert.equal(spend.check(undefined, { provider: 'anthropic' })?.reason, 'quota', 'own service at 90% blocks');
  assert.equal(spend.check(undefined, { provider: 'openai-codex' }), undefined, 'go at 94% does not block a plus run');
  assert.equal(spend.check(undefined, { provider: 'opencode-go' })?.reason, 'quota');
  assert.equal(spend.check(undefined, { provider: 'zai' })?.reason, 'meter_unreadable', 'an unmapped provider is never unmetered');
  assert.equal(spend.check(undefined)?.reason, 'meter_unreadable', 'an unknown provider is never unmetered');
  writeFileSync(file, JSON.stringify({ ts: new Date(now + 1).toISOString(), windows: { 'go.monthly': { percent: 94 } } }));
  const fresh = new Spend(() => board, () => [], () => ({ ...DEFAULTS, cloneRoot: dir, minFreeGb: 0, quotaCommand: `cat ${file}` }), () => undefined, () => now);
  assert.equal(fresh.check(undefined, { provider: 'anthropic' })?.reason, 'meter_unreadable', 'a mapped service with no window is unreadable');
});

test('caps: task and swarm caps block, running work reserves room, unpriced tokens count as unknown', () => {
  const board = boardWith(), entries: UsageEntry[] = [usage('r1', 0.6), usage('r1', 0.5), usage('r2', 0, 500)];
  let settings: SwarmSettings = { ...DEFAULTS, minFreeGb: 0 };
  const spend = new Spend(() => board, () => entries, () => settings, run => ({ r1: 't1', r2: 't2' } as Record<string, string>)[run]);
  assert.equal(spend.check(board.state.tasks.get('t1'))?.reason, 'spend_cap');
  assert.equal(spend.check(board.state.tasks.get('t2')), undefined);
  assert.deepEqual(spend.byTask().get('t2'), { usd: 0, tokens: 500, cacheRead: 0, unknown: 1 });
  settings = { ...settings, capUsd: 2, reserveUsd: 0.5 };
  board.do('orchestrator', { type: 'claim', task: 't2' });
  assert.equal(spend.check(board.state.tasks.get('t2')), undefined, '1.10 spent + 0.50 reserved < 2');
  assert.equal(spend.check(board.state.tasks.get('t2'), { starting: true })?.reason, 'spend_cap', 'a second start would pass the cap');
  settings = { ...settings, minFreeGb: 1e9 };
  assert.equal(spend.check(undefined, { starting: true })?.reason, 'disk');
});

function watch(board: Board, live: Map<string, { updated: number; state: string }>, now: () => number, limit: () => ReturnType<Spend['check']> = () => undefined) {
  const stopped: string[] = [];
  const children = { live: (id: string) => live.has(id) ? { updated: live.get(id)!.updated, info: { state: live.get(id)!.state } } : undefined,
    history: { records: new Map([['gone', { state: 'failed' }]]) }, stop: async (id: string) => { stopped.push(id); } } as unknown as Children;
  const swarm = { opened: board, kick: () => {} } as unknown as Swarm;
  return { dog: new Watchdog({ swarm, children: () => children, settings: () => ({ ...DEFAULTS }), limit, now, warn: () => {} }), stopped };
}
test('watchdog: silent once after its timer, back to running on progress, fenced past the deadline and its run stopped', () => {
  const board = boardWith(), start = Date.now();
  board.do('orchestrator', { type: 'claim', task: 't1' });
  board.do('system', { type: 'bind', task: 't1', attempt: 1, run: 'r1' });
  const live = new Map([['r1', { updated: start, state: 'running' }]]);
  let now = start + 10 * 60_000;
  const { dog, stopped } = watch(board, live, () => now);
  assert.deepEqual(dog.tick().filter(d => /t1#/.test(d)), []);
  now = start + 21 * 60_000;
  assert.deepEqual(dog.tick().filter(d => /t1#/.test(d)), ['silent t1#1']);
  assert.deepEqual(dog.tick().filter(d => /t1#/.test(d)), [], 'silent is said once');
  assert.equal(board.pending(to => to === 'orchestrator').filter(d => /no progress/.test(d.text)).length, 1);
  live.get('r1')!.updated = now;
  assert.deepEqual(dog.tick().filter(d => /t1#/.test(d)), ['progress t1#1']);
  now += 91 * 60_000;
  assert.deepEqual(dog.tick().filter(d => /t1#/.test(d)), ['fenced t1#1']);
  assert.deepEqual(stopped, ['r1']);
  assert.equal(board.state.tasks.get('t1')!.state, 'sent_back');
});

test('watchdog after a restart: an attempt whose run is gone ends; one never started is fenced; questions expire; limits reach the owner once', () => {
  const board = boardWith(), start = Date.now();
  board.do('orchestrator', { type: 'claim', task: 't1' });
  board.do('system', { type: 'bind', task: 't1', attempt: 1, run: 'gone' });
  board.do('orchestrator', { type: 'claim', task: 't2' });
  let now = start + 6 * 60_000;
  const { dog } = watch(board, new Map(), () => now, () => ({ reason: 'quota', note: 'Subscription quota at 95%.' }));
  assert.deepEqual(dog.tick().sort(), ['ended t1#1', 'fenced t2#1: unbound', 'todo quota']);
  assert.equal(board.state.tasks.get('t1')!.state, 'sent_back');
  assert.deepEqual(dog.tick(), [], 'the owner hears about the limit once');
  assert.equal(board.state.todos.size, 1);
  for (const d of board.pending()) board.ack(d.id); // The orchestrator took those items.
  const free = watch(board, new Map(), () => now);
  assert.deepEqual(free.dog.tick().sort(), ['nudged t1', 'nudged t2']);
  assert.deepEqual(free.dog.tick(), [], 'one nudge per task and state');
});

test('watchdog: a task blocked by a limit goes back to waiting once the limit clears, and only then', () => {
  const board = boardWith();
  board.do('system', { type: 'block', task: 't2', reason: 'quota', note: 'at 95%' });
  board.do('lead', { type: 'create', task: { id: 't3', auth: 'a1', title: 'three', goal: 'g' } });
  board.do('system', { type: 'block', task: 't3', reason: 'owner', note: 'needs a yes' });
  let blocked = true;
  const { dog } = watch(board, new Map(), () => Date.now(), () => blocked ? { reason: 'quota', note: 'still 95%' } : undefined);
  dog.tick();
  assert.equal(board.state.tasks.get('t2')!.state, 'blocked');
  blocked = false;
  assert.ok(dog.tick().includes('unblocked t2'));
  assert.equal(board.state.tasks.get('t2')!.state, 'queued');
  assert.equal(board.state.tasks.get('t3')!.state, 'blocked', 'an owner block is never lifted by code');
});
