// Guards the free reviewer route: the last-line verdict parse (pass, send_back, garbage), freeOnly overriding a paid Sonnet pin and
// refusing a non-free setting, a headless reviewer run in the submitted clone (spawn args, parsed verdict recorded as a Pi
// reviewer's would be, shared per-run log and $0 receipt), the no-verdict notice plus one retry then escalation, and freeOnly
// routing a Sonnet-pinned worker and its reviewer onto the free models with the pin logged once. A fake opencode is on PATH: no
// model is ever called.
import { test } from 'node:test';
import { scratch } from './scratch.ts';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { Children } from '../src/agents.ts';
import { Swarm } from '../src/board/swarm.ts';
import { boardDirectory } from '../src/board/board.ts';
import { freeLimitHit, parseReviewVerdict, readReceipts, runLogPath } from '../src/board/opencode.ts';
import { readSettings, reviewerChoice, roleChoice } from '../src/board/settings.ts';

const until = async (what: string, ok: () => boolean) => { const end = Date.now() + 15000; while (!ok()) { if (Date.now() > end) throw new Error(`Timed out: ${what}`); await new Promise(r => setTimeout(r, 20)); } };
const sh = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();
const FREE = { model: 'opencode/tinsel-alpha-free', thinking: 'max' };
const SONNET = { model: 'anthropic/claude-sonnet-5-5', thinking: 'medium' };

test('reviewer verdict parse: pass, send_back (plain and in opencode text events), garbage', () => {
  assert.deepEqual(parseReviewVerdict('ran the checks\n{"verdict":"pass","reason":"npm run check passed"}\n'), { verdict: 'pass', reason: 'npm run check passed' });
  assert.deepEqual(parseReviewVerdict('{"verdict":"send_back","reason":"npm test fails"}'), { verdict: 'send_back', reason: 'npm test fails' });
  const events = [
    JSON.stringify({ type: 'text', part: { type: 'text', text: 'ran npm test\n' } }),
    JSON.stringify({ type: 'text', part: { type: 'text', text: '{"verdict":"send_back","reason":"2 tests fail"}\n' } }),
    JSON.stringify({ type: 'step_finish', part: { tokens: { input: 1, output: 1 } } }),
  ].join('\n');
  assert.deepEqual(parseReviewVerdict(events), { verdict: 'send_back', reason: '2 tests fail' });
  assert.equal(parseReviewVerdict('looks good, ship it'), undefined, 'garbage has no verdict');
  assert.equal(parseReviewVerdict('{"verdict":"maybe","reason":"x"}'), undefined, 'an unknown verdict word is garbage');
  assert.equal(parseReviewVerdict('{"verdict":"pass"}'), undefined, 'a verdict with no reason is garbage');
  assert.equal(parseReviewVerdict(''), undefined);
  assert.ok(freeLimitHit('Error: HTTP 429 Too Many Requests', 1), 'a free-limit 429 is a hit');
  assert.ok(freeLimitHit('', 429));
  assert.equal(freeLimitHit('{"tokens":{"input":429,"output":3}}', 0), false, 'a token count of 429 is not a limit');
});

test('freeOnly: the settings parser accepts it, it overrides a Sonnet pin, and a non-free setting refuses', () => {
  const dir = join(scratch('freeonly-'), 'board');
  mkdirSync(dir, { recursive: true });
  const write = (o: object) => writeFileSync(join(dir, 'settings.json'), JSON.stringify(o));
  write({ freeOnly: true, worker: FREE, reviewer: FREE });
  assert.equal(readSettings(dir).freeOnly, true);
  assert.deepEqual(roleChoice(dir, 'worker', SONNET), FREE, 'freeOnly worker runs on the settings worker, not the Sonnet pin');
  assert.deepEqual(roleChoice(dir, 'reviewer', SONNET), FREE, 'freeOnly reviewer runs on the settings reviewer, not the Sonnet pin');
  assert.deepEqual(reviewerChoice(dir, { worker: SONNET, reviewer: SONNET }), FREE);
  write({ freeOnly: false, worker: FREE, reviewer: FREE });
  assert.deepEqual(roleChoice(dir, 'worker', SONNET), SONNET, 'without freeOnly the pin runs as before');
  write({ freeOnly: true, worker: SONNET, reviewer: FREE });
  assert.throws(() => readSettings(dir), /freeOnly.*worker/, 'a non-free worker setting refuses under freeOnly');
  assert.throws(() => roleChoice(dir, 'worker', SONNET), /freeOnly/);
  write({ freeOnly: true, worker: FREE });
  assert.throws(() => readSettings(dir), /freeOnly.*reviewer/, 'a missing reviewer setting refuses under freeOnly');
  write({ freeOnly: 'yes', worker: FREE, reviewer: FREE });
  assert.throws(() => readSettings(dir), /freeOnly.*boolean/, 'freeOnly must be a boolean');
  // No pin and no freeOnly: a free worker's reviewer follows it onto the free model instead of Sonnet.
  write({ worker: FREE });
  assert.deepEqual(reviewerChoice(dir, { worker: { model: 'opencode/tinsel-alpha-free', thinking: 'high' }, reviewer: {} }), { model: 'opencode/tinsel-alpha-free', thinking: 'high' });
  assert.deepEqual(reviewerChoice(dir, { worker: SONNET, reviewer: {} }), { model: 'anthropic/claude-sonnet-5-5', thinking: 'medium' }, 'a paid worker keeps the Sonnet reviewer');
});

test('free reviewer: headless run in the clone, verdict recorded, per-run log; garbage retries once then escalates; freeOnly overrides a Sonnet pin', async () => {
  const dir = scratch('oc-reviewer-'), profile = join(dir, 'profile'), bin = join(dir, 'bin'), log = join(dir, 'calls.log');
  const oldPath = process.env.PATH;
  try {
    mkdirSync(bin); mkdirSync(boardDirectory(profile), { recursive: true });
    writeFileSync(join(bin, 'opencode'), `#!/bin/bash
if [ "$1" = models ]; then printf 'opencode/big-pickle\\nopencode/tinsel-alpha-free\\n'; exit 0; fi
echo "$PWD|$*" >> ${log}
case "$*" in
*"You review"*)
  echo '{"type":"step_finish","part":{"tokens":{"input":11,"output":2}}}'
  if [ "$OC_REVIEW_MODE" = garbage ]; then echo 'looks plausible to me'; exit 0; fi
  if [ "$OC_REVIEW_MODE" = send_back ]; then echo '{"verdict":"send_back","reason":"npm test fails"}'; exit 0; fi
  echo '{"verdict":"pass","reason":"checks passed"}'; exit 0;;
esac
echo x >> work.txt; git add work.txt; git -c user.email=a@b -c user.name=w commit -qm work
echo '{"type":"step_finish","part":{"tokens":{"input":120,"output":7}}}'
`);
    chmodSync(join(bin, 'opencode'), 0o755);
    process.env.PATH = `${bin}:${oldPath}`;
    const source = join(dir, 'src'); mkdirSync(source);
    sh(source, 'init', '-q', '-b', 'main'); writeFileSync(join(source, 'a.txt'), 'a');
    sh(source, 'add', '.'); sh(source, '-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'base');
    const settingsFile = join(boardDirectory(profile), 'settings.json');
    const set = (o: object) => writeFileSync(settingsFile, JSON.stringify({ minFreeGb: 0, cloneRoot: dir, opencodeConcurrency: 2, ...o }));
    set({});
    const workspace = { prepare: (t: any, n: number) => { const clone = join(dir, `clone-${t.id}-${n}`); sh(dir, 'clone', '-q', source, clone); return { clone, base: sh(clone, 'rev-parse', 'HEAD') }; }, integrate: async () => '' };
    const spawned: any[] = [], warnings: string[] = [];
    const children = { spawnBound: async (input: any) => { spawned.push(input); return `run${spawned.length}`; }, history: { records: new Map() }, working: [], close: async () => {} } as unknown as Children;
    const swarm = new Swarm({ profileDirectory: profile, children: () => children, lead: async () => {}, userSaid: () => true, compress: async s => s.source, cwd: () => dir,
      relayModel: () => ({}), warn: w => warnings.push(w), usage: () => [], workspace });
    const board = swarm.open();
    const submitted = (id: string, reviewer: object) => {
      const clone = join(dir, `clone-${id}`);
      sh(dir, 'clone', '-q', source, clone);
      writeFileSync(join(clone, 'a.txt'), `changed ${id}`);
      sh(clone, 'add', '.'); sh(clone, '-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', id);
      const evidence = { kind: 'commit' as const, repo: clone, base: sh(clone, 'rev-parse', 'HEAD~1'), sha: sh(clone, 'rev-parse', 'HEAD'), files: ['a.txt'] };
      board.do('lead', { type: 'create', task: { id, words: 'go', title: id, goal: 'g', repo: { path: source, branch: 'main' }, reviewer } });
      board.do('orchestrator', { type: 'claim', task: id, base: evidence.base, clone });
      board.do(`worker:${id}#1` as any, { type: 'submit', task: id, attempt: 1, evidence });
      swarm.kick();
      return clone;
    };
    const piReviewers = () => spawned.filter(s => String(s.title).startsWith('review ')).length;
    const callsFor = (clone: string) => readFileSync(log, 'utf8').split('\n').filter(l => l.startsWith(`${clone}|run -m opencode/tinsel-alpha-free#max --format json --auto`)).length;

    // Pass: the verdict line is recorded exactly as a Pi reviewer's board_review would record it.
    process.env.OC_REVIEW_MODE = 'pass';
    const clone1 = submitted('t1', FREE);
    await until('t1 reviewed', () => board.state.tasks.get('t1')?.state === 'reviewed');
    const t1 = board.state.tasks.get('t1')!;
    assert.equal(t1.review?.verdict, 'pass');
    assert.equal(t1.review?.reason, 'checks passed');
    assert.equal(t1.review?.by, 'reviewer:t1#1');
    assert.equal(callsFor(clone1), 1, 'one headless reviewer run, in the submitted clone');
    const calls = readFileSync(log, 'utf8');
    assert.ok(calls.includes('actually run the task\'s checks'), 'the brief tells it to run the checks');
    assert.ok(calls.includes('one last line of JSON'), 'the brief asks for the verdict as the last line');
    assert.ok(readFileSync(runLogPath(boardDirectory(profile), 'oc-review-t1#1'), 'utf8').includes('checks passed'), 'reviewer stdout in the shared per-run log');
    assert.deepEqual(readReceipts(boardDirectory(profile)).filter(r => r.task === 't1').map(r => ({ model: r.model, tier: r.tier, usd: r.usd, tokens: r.tokens, exit: r.exit })),
      [{ model: 'opencode/tinsel-alpha-free', tier: 'free', usd: 0, tokens: { input: 11, output: 2 }, exit: 0 }]);
    assert.equal(piReviewers(), 0, 'no Pi reviewer ran');

    // Garbage: notice, one retry, then escalation; still no verdict and no Pi reviewer.
    process.env.OC_REVIEW_MODE = 'garbage';
    const clone2 = submitted('t2', FREE);
    await until('t2 escalated', () => [...board.state.todos.values()].some(t => t.text.includes('t2#1') && t.text.includes('ended without a verdict')));
    assert.equal(board.state.tasks.get('t2')!.state, 'submitted');
    assert.equal(board.state.tasks.get('t2')!.review, undefined);
    assert.ok([...board.state.deliveries.values()].filter(d => d.task === 't2' && d.text.includes('reviewer of t2#1 ended without a verdict') || d.text.includes('t2#1: reviewer ended without a verdict')).length >= 2, 'notices for both attempts');
    assert.equal(callsFor(clone2), 2, 'exactly one retry on the free route');
    assert.equal(piReviewers(), 0);

    // freeOnly: a Sonnet-pinned worker (and its reviewer) runs free instead; the pin is logged once, never run on Pi.
    process.env.OC_REVIEW_MODE = 'pass';
    set({ freeOnly: true, worker: FREE, reviewer: FREE });
    board.do('lead', { type: 'create', task: { id: 't3', words: 'go', title: 't3', goal: 'g', repo: { path: source, branch: 'main' }, worker: SONNET } });
    assert.match(await swarm.startWorker('t3', 'do it', {}), /Started t3#1 as oc-t3#1 \(free tier\)/);
    await until('t3 reviewed', () => board.state.tasks.get('t3')?.state === 'reviewed');
    assert.equal(warnings.filter(w => /freeOnly.*worker.*claude-sonnet-5-5/.test(w)).length, 1, 'the paid pin is logged once');
    assert.equal(piReviewers(), 0, 'neither the worker nor the reviewer ran on a paid Pi model');
    const clone3 = board.state.tasks.get('t3')!.attempts[0].clone!;
    assert.equal(callsFor(clone3), 2, 'free worker and free reviewer in the same clone');
    assert.ok(readFileSync(runLogPath(boardDirectory(profile), 'oc-t3#1'), 'utf8').includes('step_finish'), 'worker stdout in the same per-run log');
    assert.ok(readFileSync(runLogPath(boardDirectory(profile), 'oc-review-t3#1'), 'utf8').includes('checks passed'));
    await swarm.close();
  } finally { process.env.PATH = oldPath; delete process.env.OC_REVIEW_MODE; rmSync(dir, { recursive: true, force: true }); }
});
