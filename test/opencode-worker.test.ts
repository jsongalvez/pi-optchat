// Guards money and quota on the free opencode route: spawn args and cwd (never a paid model), $0 free-tier tokens parsed from the
// process's own output, quota stop bypassed only for the exact free model while the disk stop and concurrency cap still hold. A
// free worker's submission is reviewed on the same free route (verdict line parsed and recorded, $0 receipt).
import { test } from 'node:test';
import { scratch } from './scratch.ts';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { Children } from '../src/agents.ts';
import { Swarm } from '../src/board/swarm.ts';
import { boardDirectory } from '../src/board/board.ts';
import { readReceipts } from '../src/board/opencode.ts';
import { readSettings } from '../src/board/settings.ts';

const until = async (what: string, ok: () => boolean) => { const end = Date.now() + 15000; while (!ok()) { if (Date.now() > end) throw new Error(`Timed out: ${what}`); await new Promise(r => setTimeout(r, 20)); } };
const sh = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();

test('free opencode worker: spawn args, cwd=clone, $0 tokens, quota bypass, disk and concurrency stops, no paid substitute', async () => {
  const dir = scratch('oc-test-'), profile = join(dir, 'profile'), bin = join(dir, 'bin'), log = join(dir, 'calls.log');
  const oldPath = process.env.PATH;
  try {
    mkdirSync(bin); mkdirSync(boardDirectory(profile), { recursive: true });
    writeFileSync(join(bin, 'opencode'), `#!/bin/bash
if [ "$1" = models ]; then printf 'opencode/big-pickle\\nopencode/tinsel-alpha-free\\n'; exit 0; fi
echo "$PWD|$*" >> ${log}
case "$*" in *"You review"*) echo '{"type":"step_finish","part":{"tokens":{"input":10,"output":1}}}'; echo '{"verdict":"pass","reason":"checks passed"}'; exit 0;; esac
echo x >> work.txt; git add work.txt; git -c user.email=a@b -c user.name=w commit -qm work
echo '{"type":"step_finish","part":{"tokens":{"input":120,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}}'
echo '{"type":"step_finish","part":{"tokens":{"input":30,"output":3}}}'
sleep ${'$'}{OC_SLEEP:-0}
`);
    chmodSync(join(bin, 'opencode'), 0o755);
    process.env.PATH = `${bin}:${oldPath}`;
    const source = join(dir, 'src'); mkdirSync(source);
    sh(source, 'init', '-q', '-b', 'main'); writeFileSync(join(source, 'a.txt'), 'a');
    sh(source, 'add', '.'); sh(source, '-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'base');
    const settingsFile = join(boardDirectory(profile), 'settings.json');
    const set = (o: object) => writeFileSync(settingsFile, JSON.stringify({ minFreeGb: 0, cloneRoot: dir, opencodeConcurrency: 1, quotaCommand: `echo '{"ts":"'$(date -u +%FT%TZ)'","windows":{"claude.five_hour":{"percent":99},"plus.five_hour":{"percent":99}}}'`, ...o }));
    set({});
    const workspace = { prepare: (t: any, n: number) => { const clone = join(dir, `clone-${t.id}-${n}`); sh(dir, 'clone', '-q', source, clone); return { clone, base: sh(clone, 'rev-parse', 'HEAD') }; }, integrate: async () => '' };
    const children = { spawnBound: async () => { throw new Error('a Pi run must not start'); }, history: { records: new Map() }, working: [], close: async () => {} } as unknown as Children;
    const swarm = new Swarm({ profileDirectory: profile, children: () => children, lead: async () => {}, userSaid: () => true, compress: async s => s.source, cwd: () => dir,
      relayModel: () => ({}), warn: () => {}, usage: () => [], workspace });
    const board = swarm.open();
    const make = (id: string, model: string) => board.do('lead', { type: 'create', task: { id, words: 'go', title: id, goal: 'g', repo: { path: source, branch: 'main' }, worker: { model } } });
    make('t1', 'opencode/tinsel-alpha-free'); make('t2', 'opencode/tinsel-alpha-free'); make('p1', 'opencode/big-pickle'); make('m1', 'opencode/missing-free');

    // Paid or unlisted opencode models fail closed before any claim.
    await assert.rejects(async () => swarm.startWorker('p1', 'b', {}), /not a free opencode model/);
    await assert.rejects(async () => swarm.startWorker('m1', 'b', {}), /does not list/);
    assert.equal(board.state.tasks.get('p1')!.attempts.length + board.state.tasks.get('m1')!.attempts.length, 0);
    // Quota is at 99% for every service, yet the free route is admitted; a Pi route is still stopped.
    assert.equal(swarm.admit(board.state.tasks.get('t1'), 'worker'), undefined, 'free route skips the quota stop');
    assert.equal(swarm.admit(board.state.tasks.get('t1'), 'worker', 'anthropic/claude-sonnet-5-5')?.reason, 'quota', 'paid route keeps it');

    // Disk stop still applies.
    set({ minFreeGb: 1e9, stopFreeGb: 1e9, opencodeConcurrency: 1 });
    assert.match(await swarm.startWorker('t1', 'b', {}), /Not started.*GB free/);
    assert.equal(board.state.tasks.get('t1')!.blocked?.reason, 'disk');
    board.do('orchestrator', { type: 'unblock', task: 't1' });
    set({ opencodeConcurrency: 1 });
    process.env.OC_SLEEP = '1';
    assert.match(await swarm.startWorker('t1', 'do it', {}), /Started t1#1 as oc-t1#1 \(free tier\)/);
    assert.match(await swarm.startWorker('t2', 'b', {}), /Not started.*opencodeConcurrency/, 'cap of one running worker');
    await until('t1 submitted', () => board.state.tasks.get('t1')?.state === 'submitted');
    delete process.env.OC_SLEEP;
    // The free worker's reviewer runs on the same free route, not Sonnet: its verdict is recorded before these reads.
    await until('t1 reviewed by the free reviewer', () => board.state.tasks.get('t1')?.state === 'reviewed');

    const [call] = readFileSync(log, 'utf8').trim().split('\n'), clone = board.state.tasks.get('t1')!.attempts[0].clone!;
    assert.ok(call.startsWith(`${clone}|run -m opencode/tinsel-alpha-free#max --format json`), call);
    assert.equal(board.state.tasks.get('t1')!.evidence?.kind, 'commit');
    assert.equal(board.state.tasks.get('t1')!.review?.verdict, 'pass');
    assert.deepEqual(readReceipts(boardDirectory(profile)).map(r => ({ tier: r.tier, usd: r.usd, tokens: r.tokens, exit: r.exit })),
      [{ tier: 'free', usd: 0, tokens: { input: 150, output: 10 }, exit: 0 }, { tier: 'free', usd: 0, tokens: { input: 10, output: 1 }, exit: 0 }]);
    assert.equal(swarm.opencodeLive.size, 0);
    assert.equal(readSettings(boardDirectory(profile)).opencodeConcurrency, 1);
    assert.throws(() => { set({ freeModels: 'x' }); readSettings(boardDirectory(profile)); }, /freeModels/);
    await swarm.close();
  } finally { process.env.PATH = oldPath; delete process.env.OC_SLEEP; rmSync(dir, { recursive: true, force: true }); }
});
