// Guards money and quota: a denied request never reaches the transport (zero requests), an unreadable or stale quota meter
// blocks instead of reading as zero, a run is stopped by its own service's quota only (another's never stops it, an unmapped
// provider or missing service blocks), caps count reserved room for running work, unpriced usage is counted as unknown, not free;
// and the watchdog marks silence once, fences past the deadline, ends attempts whose run is gone, and tells the owner once.
import { test } from 'node:test';
import { scratch } from './scratch.ts';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { Board } from '../src/board/board.ts';
import { gatedRuntime, readQuota, Spend } from '../src/board/spend.ts';
import { cleanJunk, diskNote, type Fs } from '../src/board/disk.ts';
import { DEFAULTS, type SwarmSettings } from '../src/board/settings.ts';
import { Watchdog } from '../src/board/watchdog.ts';
import type { Swarm } from '../src/board/swarm.ts';
import type { Children } from '../src/agents.ts';
import type { UsageEntry } from '../src/usage.ts';
import type { Task } from '../src/board/types.ts';

const temp = () => scratch('spend-');
const usage = (runId: string, total: number, tokens = 1000): UsageEntry => ({ date: new Date().toISOString(), role: 'subagent', model: 'm', runId,
  usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total } } });
function boardWith(dir = temp()) {
  const board = new Board(dir);
  board.do('lead', { type: 'create', task: { id: 't1', words: 'go', title: 'one', goal: 'g', capUsd: 1 } });
  board.do('lead', { type: 'create', task: { id: 't2', words: 'go', title: 'two', goal: 'g' } });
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
  settings = { ...settings, minFreeGb: 1e9, stopFreeGb: 1e9 };
  assert.equal(spend.check(undefined, { starting: true })?.reason, 'disk');
});

test('5h meter: near its limit work pauses (no hard cap) and the watchdog resumes it after the reset; a weekly limit still holds it', () => {
  const dir = temp(), file = join(dir, 'q.json'), board = boardWith(), start = Date.now();
  let now = start;
  const settings = (): SwarmSettings => ({ ...DEFAULTS, cloneRoot: dir, minFreeGb: 0, quotaCommand: `cat ${file}` });
  const spend = new Spend(() => board, () => [], settings, () => undefined, () => now);
  const meter = (five: number, weekly: number) => { now += 61_000; writeFileSync(file, JSON.stringify({ ts: new Date(now).toISOString(), windows: { 'claude.five_hour': { percent: five }, 'claude.weekly': { percent: weekly } } })); }; // >60s apart: past Spend's reading cache
  board.do('orchestrator', { type: 'claim', task: 't1' });
  board.do('system', { type: 'bind', task: 't1', attempt: 1, run: 'r1' });
  const live = new Map([['r1', { updated: start, state: 'running' }]]);
  const task = board.state.tasks.get('t1')!;
  meter(95, 10);
  const paused = spend.check(task, { provider: 'anthropic' });
  assert.equal(paused?.reason, 'quota'); assert.deepEqual(paused?.pause, { service: 'claude' }, '5h near its limit is a pause, not a refusal');
  board.do('system', { type: 'pause', task: 't1', attempt: 1, service: paused!.pause!.service, note: paused!.note });
  const { dog } = watch(board, live, () => now, t => spend.check(t, { provider: 'anthropic' }));
  now = start + 200 * 60_000; meter(95, 10); // Well past the silent/fence timers: a paused attempt is neither.
  dog.tick();
  assert.equal(task.attempts[0].state, 'paused', 'still paused while the 5h meter is high');
  meter(5, 95); // The 5h window reset, but the weekly meter is at its limit: unchanged hard stop, no resume.
  assert.equal(spend.check(task, { provider: 'anthropic' })?.pause, undefined);
  dog.tick();
  assert.equal(task.attempts[0].state, 'paused', 'not resumed into a weekly hard limit');
  meter(5, 10);
  assert.ok(dog.tick().includes('resumed t1#1'), 'resumed automatically once the meter cleared');
  assert.equal(task.attempts[0].state, 'running'); assert.equal(task.attempts[0].pause, undefined);
});

test('low disk: the board deletes its own junk first (landed/cancelled clones, old landing scratch) and logs it; it stops only under the floor', () => {
  const root = '/fake-clones', sizes = new Map<string, number>(), present = new Set<string>();
  for (const [p, n] of [['t1#1', 40], ['t2#1', 30], ['t3#1', 50], ['t4#1', 20], ['t4#2', 60], ['land-old', 10], ['land-young', 5], ['other', 5]] as [string, number][]) { present.add(`${root}/${p}`); sizes.set(`${root}/${p}`, n * 1e6); }
  const fs: Fs = { exists: p => present.has(p), list: d => d === root ? [...present].filter(p => p.startsWith(`${root}/`)).map(p => p.slice(root.length + 1)) : [],
    bytes: p => sizes.get(p) ?? 0, remove: p => { present.delete(p); } };
  const attempt = (n: number, clone: string, state = 'finished') => ({ n, state, started: '', progress: '', clone });
  const state = { tasks: new Map([
    ['t1', { id: 't1', state: 'accepted', landed: 'abc', repo: {}, attempts: [attempt(1, `${root}/t1#1`)] }],
    ['t2', { id: 't2', state: 'cancelled', attempts: [attempt(1, `${root}/t2#1`, 'fenced')] }],
    ['t3', { id: 't3', state: 'claimed', attempts: [attempt(1, `${root}/t3#1`, 'running')] }],
    ['t4', { id: 't4', state: 'submitted', attempts: [attempt(1, `${root}/t4#1`), attempt(2, `${root}/t4#2`, 'running')] }],
  ]) } as unknown as Parameters<typeof cleanJunk>[0];
  const freed = cleanJunk(state, root, Date.now(), { fs, ageOf: p => p.endsWith('land-old') ? 2 * 3_600_000 : 1000 });
  assert.deepEqual([...present].sort(), [`${root}/land-young`, `${root}/other`, `${root}/t3#1`, `${root}/t4#2`], 'only its own finished junk went: no live clone, no young scratch, nothing else');
  assert.match(freed.join('\n'), /t1#1: clone of accepted t1, 40 MB/); assert.match(freed.join('\n'), /land-old: leftover landing scratch/);
  // Under 3 GB: clean, log what was freed, and carry on. Still under 1 GB after: only then stop.
  const logged: string[] = []; let free = 2.5;
  const note = diskNote(['/'], { minFreeGb: 3, stopFreeGb: 1 }, () => free, () => { free = 3.5; return freed; }, lines => logged.push(...lines));
  assert.equal(note, undefined); assert.deepEqual(logged, freed);
  const stop = diskNote(['/'], { minFreeGb: 3, stopFreeGb: 1 }, () => 0.5, () => [], lines => logged.push(...lines));
  assert.match(stop ?? '', /after cleaning its own junk, under the 1 GB floor/); assert.equal(logged.at(-1), 'nothing of its own to delete');
  const board = boardWith(); let gb = 2.5; const said: string[][] = [];
  const spend = new Spend(() => board, () => [], () => ({ ...DEFAULTS, minFreeGb: 3, stopFreeGb: 1 }), () => undefined, () => Date.now(), () => [],
    { free: () => gb, cleanup: () => { gb = 3.2; return ['clone freed']; }, logFreed: lines => said.push(lines) });
  assert.equal(spend.check(undefined, { starting: true }), undefined, 'a start is not refused while cleanup gets back over 3 GB');
  assert.deepEqual(said, [['clone freed']]);
  gb = 0.4;
  const stuck = new Spend(() => board, () => [], () => ({ ...DEFAULTS, minFreeGb: 3, stopFreeGb: 1 }), () => undefined, () => Date.now(), () => [],
    { free: () => gb, cleanup: () => [], logFreed: () => {} });
  assert.equal(stuck.check(undefined, { starting: true })?.reason, 'disk', 'still under 1 GB after cleanup: stop');
});

test('low disk on another filesystem: "/" is reported, never cleaned; a low clone root is cleaned and re-checked', () => {
  const logged: string[] = []; let cleaned = 0;
  const note = diskNote(['/mnt/data/clones', '/'], { minFreeGb: 3, stopFreeGb: 1, canClean: p => p !== '/' },
    p => p === '/' ? 0.5 : 50, () => { cleaned++; return []; }, lines => logged.push(...lines));
  assert.equal(cleaned, 0, 'cleanup is not run for a path it cannot free');
  assert.match(note ?? '', /0\.5 GB free on \/, under the 1 GB floor/);
  assert.match(note ?? '', /board clones live on another filesystem/);
  assert.deepEqual([...logged], []);
  let gb = 2.5;
  const ok = diskNote(['/mnt/data/clones'], { minFreeGb: 3, stopFreeGb: 1, canClean: () => true }, () => gb,
    () => { cleaned++; gb = 4; return ['clone freed']; }, lines => logged.push(...lines));
  assert.equal(ok, undefined); assert.equal(cleaned, 1); assert.deepEqual(logged, ['clone freed']);
});

function watch(board: Board, live: Map<string, { updated: number; state: string }>, now: () => number, limit: (task?: Task) => ReturnType<Spend['check']> = () => undefined) {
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
  board.do('lead', { type: 'create', task: { id: 't3', words: 'go', title: 'three', goal: 'g' } });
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
