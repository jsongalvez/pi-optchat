// Guards the three headless-liveness bugs of 2026-12-05 with a fake opencode on PATH (no network, no model): (1) a running free
// worker is alive by its process and stdout JSON events — the watchdog records that progress on the board instead of flagging no
// progress, a guide to it is recorded undeliverable-to-headless (never "no longer running"), and its prompt says web search is
// unavailable headless; (2) cancelling a task kills the worker's whole process group and ends the attempt; (3) a free-limit 429
// pauses the attempt (not failed), holds new opencode starts, and the watchdog probes again (retryAfterMs capped at 10 minutes,
// one start) and resumes the same attempt.
import { test } from 'node:test';
import { scratch } from './scratch.ts';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { Children } from '../src/agents.ts';
import { Swarm } from '../src/board/swarm.ts';
import { boardDirectory } from '../src/board/board.ts';
import { freeLimitBackoffMs, freeLimitHit, opencodeAlive, parseRetryAfterMs, runLogPath } from '../src/board/opencode.ts';
import { relayTool } from '../src/board/tools.ts';

const until = async (what: string, ok: () => boolean, ms = 15000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error(`Timed out: ${what}`); await new Promise(r => setTimeout(r, 20)); } };
const sh = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();
const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function fixture() {
  const dir = scratch('oc-liveness-'), profile = join(dir, 'profile'), bin = join(dir, 'bin'), log = join(dir, 'calls.log');
  const oldPath = process.env.PATH;
  mkdirSync(bin); mkdirSync(boardDirectory(profile), { recursive: true });
  const script = [
    '#!/bin/bash',
    'if [ "$1" = models ]; then printf \'opencode/big-pickle\\nopencode/tinsel-alpha-free\\n\'; exit 0; fi',
    'echo "$PWD|$*" >> "$OC_LOG"',
    'case "$*" in *"You review"*) echo \'{"type":"step_finish","part":{"tokens":{"input":10,"output":1}}}\'; echo \'{"verdict":"pass","reason":"checks passed"}\'; exit 0;; esac',
    'case "${OC_MODE:-ok}" in',
    // Reap the child on TERM; the trap does not signal it, so killing only the shell still fails the test.
    'cancel) sleep 30 & child=$!; trap \'wait "$child"; exit 0\' TERM; echo "$child" > "$OC_PIDFILE"; echo \'{"type":"step_start","part":{}}\'; wait; exit 0;;',
    'events) echo \'{"type":"step_start","part":{}}\'; echo \'{"type":"text","part":{"type":"text","text":"working"}}\'; sleep "${OC_SLEEP:-2}" ;;',
    'limit) n=$(cat "$OC_STATE" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$OC_STATE"; if [ "$n" = 1 ]; then echo \'{"type":"error","error":{"name":"FreeUsageLimitError","retryAfterMs":500}}\'; exit 42; fi ;;',
    'esac',
    'echo x >> work.txt; git add work.txt; git -c user.email=a@b -c user.name=w commit -qm work',
    'echo \'{"type":"step_finish","part":{"tokens":{"input":120,"output":7}}}\'',
    '',
  ].join('\n');
  writeFileSync(join(bin, 'opencode'), script);
  chmodSync(join(bin, 'opencode'), 0o755);
  process.env.PATH = `${bin}:${oldPath}`;
  process.env.OC_LOG = log; process.env.OC_PIDFILE = join(dir, 'child.pid'); process.env.OC_STATE = join(dir, 'state');
  delete process.env.OC_SLEEP;
  const source = join(dir, 'src'); mkdirSync(source);
  sh(source, 'init', '-q', '-b', 'main'); writeFileSync(join(source, 'a.txt'), 'a');
  sh(source, 'add', '.'); sh(source, '-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'base');
  writeFileSync(join(boardDirectory(profile), 'settings.json'), JSON.stringify({ minFreeGb: 0, cloneRoot: dir, opencodeConcurrency: 2, watchSeconds: 3600 }));
  const workspace = { prepare: (t: any, n: number) => { const clone = join(dir, `clone-${t.id}-${n}`); sh(dir, 'clone', '-q', source, clone); return { clone, base: sh(clone, 'rev-parse', 'HEAD') }; }, integrate: async () => '' };
  const tellCalls: unknown[][] = [];
  const children = { spawnBound: async () => 'pi-relay', live: () => undefined, tell: async (...a: unknown[]) => { tellCalls.push(a); }, history: { records: new Map() }, working: [], close: async () => {} } as unknown as Children;
  const swarm = new Swarm({ profileDirectory: profile, children: () => children, lead: async () => {}, userSaid: () => true, compress: async s => s.source, cwd: () => dir,
    relayModel: () => ({}), warn: () => {}, usage: () => [], workspace });
  const board = swarm.open();
  const make = (id: string) => board.do('lead', { type: 'create', task: { id, words: 'go', title: id, goal: 'g', repo: { path: source, branch: 'main' }, worker: { model: 'opencode/tinsel-alpha-free' } } });
  const cleanup = async () => { await swarm.close(); process.env.PATH = oldPath; for (const k of ['OC_LOG', 'OC_PIDFILE', 'OC_STATE', 'OC_MODE', 'OC_SLEEP']) delete process.env[k]; rmSync(dir, { recursive: true, force: true }); };
  return { dir, log, swarm, board, make, cleanup, tellCalls };
}

test('headless liveness: process + JSON events are progress (not "no progress"), and a guide is undeliverable-to-headless, not "not running"', async () => {
  const f = await fixture();
  try {
    process.env.OC_MODE = 'events'; process.env.OC_SLEEP = '30';
    f.make('t1');
    assert.match(await f.swarm.startWorker('t1', 'do it', {}), /Started t1#1 as oc-t1#1/);
    await until('worker emitting JSON events', () => (f.swarm.opencodeLive.get('oc-t1#1')?.events ?? 0) >= 2);
    const live = f.swarm.opencodeLive.get('oc-t1#1')!;
    assert.ok(opencodeAlive(live), 'the process itself is alive');
    assert.match(readFileSync(runLogPath(f.swarm.dir, 'oc-t1#1'), 'utf8'), /"text":"working"/, 'Watch can read output before the worker exits');
    assert.match(readFileSync(f.log, 'utf8'), /[Ww]eb search is unavailable in headless/, 'the headless worker prompt says web search is unavailable');
    assert.match(f.swarm.view().tasks.find(t => t.id === 't1')?.activity ?? '', /opencode: .*events/, 'the board view shows the free worker\'s progress');
    // The board's own progress goes stale while events keep arriving (the 2026-12-05 false "no progress"): the watchdog records the events.
    const attempt = f.board.state.tasks.get('t1')!.attempts[0];
    attempt.progress = new Date(Date.now() - 31 * 60_000).toISOString();
    live.updated = Date.now() - 31 * 60_000; live.lastEventAt = Date.now();
    const did = f.swarm.watchdog().tick();
    assert.ok(did.includes('progress t1#1'), did.join(', '));
    assert.equal(attempt.state, 'running', 'alive and emitting: not silent');
    assert.ok(Date.now() - Date.parse(attempt.progress) < 10_000, 'progress recorded on the board');
    assert.ok(![...f.board.state.deliveries.values()].some(d => d.task === 't1' && /no progress/.test(d.text)), 'never flagged no-progress');
    // A guide to a headless worker cannot be delivered (no inbox), and the board says exactly that.
    f.board.do('orchestrator', { type: 'guide', task: 't1', text: 'mind the tests' });
    f.swarm.kick();
    await until('guide rerouted as undeliverable-to-headless', () => [...f.board.state.deliveries.values()].some(d => d.to === 'orchestrator' && d.text.includes('undeliverable to a headless opencode worker')));
    const rerouted = [...f.board.state.deliveries.values()].find(d => d.to === 'orchestrator' && d.text.includes('undeliverable to a headless opencode worker'))!;
    assert.ok(!/no longer running/.test(rerouted.text), 'not misreported as stopped');
    assert.equal(f.tellCalls.length, 0, 'no Pi tell was attempted for a headless worker');
    assert.equal(attempt.state, 'running', 'the worker itself never stopped');
    f.swarm.cancelTask('t1', 'test done', 'orchestrator');
  } finally { await f.cleanup(); }
});

test('cancel kills the opencode worker\'s process group and ends the attempt', async () => {
  const f = await fixture();
  try {
    process.env.OC_MODE = 'cancel';
    f.make('t1');
    assert.match(await f.swarm.startWorker('t1', 'do it', {}), /Started t1#1 as oc-t1#1/);
    await until('worker child running', () => existsSync(process.env.OC_PIDFILE!) && readFileSync(process.env.OC_PIDFILE!, 'utf8').trim().length > 0);
    const childPid = Number(readFileSync(process.env.OC_PIDFILE!, 'utf8').trim());
    assert.ok(pidAlive(childPid), 'the worker\'s child is running before the cancel');
    const tool = relayTool(f.swarm) as unknown as { execute: (id: string, a: unknown) => Promise<{ content: { text: string }[] }> };
    assert.match((await tool.execute('x', { action: 'cancel', task: 't1', reason: 'no longer needed' })).content[0].text, /cancelled/);
    const task = f.board.state.tasks.get('t1')!;
    assert.equal(task.state, 'cancelled');
    assert.equal(task.attempts[0].state, 'fenced', 'the attempt ends with the cancel');
    await until('the whole process group is dead', () => !pidAlive(childPid));
    assert.equal(f.swarm.opencodeLive.size, 0, 'no headless run survives the cancel');
  } finally { await f.cleanup(); }
});

test('close kills a live detached opencode worker and its child', async () => {
  const f = await fixture();
  try {
    process.env.OC_MODE = 'cancel';
    f.make('t1');
    assert.match(await f.swarm.startWorker('t1', 'do it', {}), /Started t1#1 as oc-t1#1/);
    const live = f.swarm.opencodeLive.get('oc-t1#1')!;
    await until('worker emitted its first event after starting the child', () => (live.events ?? 0) > 0);
    const childPid = Number(readFileSync(process.env.OC_PIDFILE!, 'utf8').trim());
    assert.ok(opencodeAlive(live) && pidAlive(childPid));
    await f.swarm.close();
    await until('the worker and its child exited', () => !opencodeAlive(live) && !pidAlive(childPid));
    assert.equal(f.swarm.opencodeLive.size, 0);
  } finally { await f.cleanup(); }
});

test('free-limit detection reads error events, not assistant or tool output', () => {
  const source = "test/compactor-retry.test.ts: assert.match(error, /FreeUsageLimitError|rate limit|429/);";
  for (const type of ['text', 'reasoning', 'tool_use', 'tool_result', 'step_start', 'step_finish']) {
    const event = JSON.stringify({ type, part: { text: source, state: { output: source } } });
    assert.equal(freeLimitHit(event, 0), false, type);
    assert.equal(freeLimitHit(event, 1), false, type);
  }
  assert.equal(freeLimitHit(source, 0), false, 'plain output on success');
  assert.equal(freeLimitHit(JSON.stringify({ verdict: 'pass', reason: source }), 1), false);
  assert.equal(freeLimitHit('{"type":"error","error":{"name":"FreeUsageLimitError","retryAfterMs":500}}', 0), true);
  assert.equal(freeLimitHit('{"error":{"statusCode":429}}', 1), true);
  assert.equal(freeLimitHit('{"error":"rate limit exceeded"}', 0), true);
  assert.equal(freeLimitHit('Error: HTTP 429 Too Many Requests', 1), true);
  assert.equal(freeLimitHit('', 429), true);
});

test('free-limit 429: attempt paused (not failed), new starts held, one probe after retryAfterMs resumes the same attempt', async () => {
  assert.equal(parseRetryAfterMs('{"name":"FreeUsageLimitError","retryAfterMs":4500}'), 4500);
  assert.equal(freeLimitBackoffMs('{"retryAfterMs":3600000}', 0), 600_000, 'a huge retryAfterMs still probes within 10 minutes');
  assert.equal(freeLimitBackoffMs('FreeUsageLimitError', 99), 600_000, 'the exponential backoff caps at 10 minutes');
  assert.ok(freeLimitHit('FreeUsageLimitError: retryAfterMs 500', 42));
  const f = await fixture();
  try {
    process.env.OC_MODE = 'limit';
    f.make('t1'); f.make('t2');
    assert.match(await f.swarm.startWorker('t1', 'do it', {}), /Started t1#1 as oc-t1#1/);
    await until('t1 paused by the 429', () => f.board.state.tasks.get('t1')?.attempts[0]?.state === 'paused');
    const t1 = f.board.state.tasks.get('t1')!, attempt = t1.attempts[0];
    assert.equal(t1.state, 'claimed', 'paused, not sent back as failed');
    const untilMs = Date.parse(attempt.pause?.until ?? '');
    assert.ok(Number.isFinite(untilMs) && untilMs > Date.parse(attempt.pause!.since) && untilMs - Date.parse(attempt.pause!.since) <= 600_000, `probe scheduled within 10 minutes (${attempt.pause?.until})`);
    assert.match(await f.swarm.startWorker('t2', 'do it', {}), /Not started.*free limit/, 'new opencode starts are held during the backoff');
    assert.equal(f.board.state.tasks.get('t2')!.attempts.length, 0, 'a held start claims nothing');
    await sleep(750); // past the fake's retryAfterMs of 500
    const did = f.swarm.watchdog().tick();
    assert.ok(did.includes('resumed t1#1'), did.join(', '));
    await until('t1 reviewed after the probe', () => f.board.state.tasks.get('t1')?.state === 'reviewed');
    assert.equal(f.board.state.tasks.get('t1')!.attempts.length, 1, 'the same attempt resumed, no new attempt');
    assert.equal(f.board.state.tasks.get('t1')!.attempts[0].state, 'finished');
    assert.equal(f.board.state.tasks.get('t1')!.attempts[0].pause, undefined);
    assert.equal(readFileSync(process.env.OC_STATE!, 'utf8').trim(), '2', 'exactly one probe start ran the worker again');
  } finally { await f.cleanup(); }
});
