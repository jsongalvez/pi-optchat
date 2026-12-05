// Guards the landing boundary (repo + branch + remote): a push-bound task is never recorded without a destination, a missing one is
// filled from the repository's tracked upstream or refused before recording, and a reviewed commit already on the destination is
// recorded as landed instead of escalating an empty merge. Isolated git fixtures only; no real remotes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Board } from '../src/board/board.ts';
import { buildEvidence } from '../src/board/evidence.ts';
import { leadTool } from '../src/board/tools.ts';
import { Workspaces } from '../src/board/workspace.ts';

const sh = (cwd: string, cmd: string) => execFileSync('bash', ['-c', cmd], { cwd, encoding: 'utf8' }).trim();
function world(ops: string[], track: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'dest-')), bare = join(dir, 'remote.git'), source = join(dir, 'source');
  sh(dir, `git init -q --bare -b main ${bare} && git init -q -b main source && cd source && git config user.email t@t && git config user.name t && echo base > base.txt && git add . && git commit -qm base && git remote add origin ${bare} && git push -q ${track ? '-u' : ''} origin main`);
  const board = new Board(join(dir, 'board'));
  board.do('lead', { type: 'authorize', id: 'a1', words: 'go', scope: 's', operations: ops as any, policy: 'v1' });
  const swarm = { open: () => board, ownerRefusal: () => undefined, kick: () => {} } as any;
  const create = async (id: string, extra: Record<string, unknown> = {}) => (await (leadTool(() => swarm) as any).execute('x', { action: 'task', auth: 'a1', task: id, title: id, goal: 'g', owned: 'f*', repo: source, ...extra })).content[0].text as string;
  return { dir, bare, source, board, swarm, create };
}

test('a push-bound task without a destination is filled from the tracked upstream, or refused before anything is recorded', async () => {
  const w = world(['build', 'push'], true);
  await w.create('t1');
  assert.deepEqual(w.board.state.tasks.get('t1')!.repo, { path: w.source, branch: 'main', remote: 'origin' });
  const n = world(['build', 'push'], false);
  assert.match(await n.create('t1'), /Refused: .*tracks no upstream/);
  assert.equal(n.board.state.tasks.size, 0, 'a refused task is not recorded');
  await n.create('t2', { remote: 'origin' }); // a named destination needs no upstream
  assert.equal(n.board.state.tasks.get('t2')!.repo!.remote, 'origin');
  assert.match(await n.create('t3', { remote: 'nowhere' }), /Refused: .*no remote nowhere/);
  const m = world(['build', 'push'], true); // several merge values: git @{upstream} says origin/other, a bare read would say local
  sh(m.source, 'git branch -m local && git config branch.local.remote origin && git config --unset-all branch.local.merge; git config --add branch.local.merge refs/heads/other && git config --add branch.local.merge refs/heads/local');
  assert.match(await m.create('t1'), /Refused: .*several upstream branches/);
  assert.equal(m.board.state.tasks.size, 0);
  const b = world(['build'], false); // not push-bound: unchanged
  await b.create('t1');
  assert.equal(b.board.state.tasks.get('t1')!.repo!.remote, undefined);
});

test('integrate fills a legacy task without a remote, and records a commit already on the destination as landed without merging or pushing', async () => {
  const w = world(['build', 'push'], true);
  w.board.do('lead', { type: 'create', task: { id: 't1', auth: 'a1', title: 't1', goal: 'g', owned: ['f*'], repo: { path: w.source, branch: 'main' } } });
  const ws = new Workspaces(() => w.board, { root: join(w.dir, 'clones'), minFreeGb: 0 });
  const space = ws.prepare(w.board.state.tasks.get('t1')!, 1);
  w.board.do('orchestrator', { type: 'claim', task: 't1', ...space });
  sh(space.clone, 'echo a > f1.txt && git add -A && git commit -qm a');
  const sha = sh(space.clone, 'git rev-parse HEAD');
  sh(space.clone, `git push -q ${w.bare} HEAD:refs/heads/main`); // the commit reached the destination by other means
  const t = w.board.state.tasks.get('t1')!;
  w.board.do('worker:t1#1', { type: 'submit', task: 't1', attempt: 1, evidence: buildEvidence(t, { kind: 'commit', repo: space.clone }, space.base, space.clone) });
  w.board.do('reviewer:t1#1', { type: 'review', task: 't1', verdict: 'pass', reason: 'ok' });
  w.board.do('orchestrator', { type: 'accept', task: 't1' });
  assert.match(await ws.integrate(w.board.state.tasks.get('t1')!), /already on origin\/main: recorded as landed/);
  assert.equal(w.board.state.tasks.get('t1')!.landed, sha);
  assert.equal(sh(w.dir, `git --git-dir=${w.bare} rev-list --count main`), '2', 'no merge commit was added');
  assert.equal(w.board.pending(to => to === 'orchestrator').filter(x => /Integration of/.test(x.text)).length, 0, 'nothing escalated');
  // No upstream and no remote: refused, not guessed.
  const n = world(['build', 'push'], false);
  n.board.do('lead', { type: 'create', task: { id: 't1', auth: 'a1', title: 't1', goal: 'g', owned: ['f*'], repo: { path: n.source, branch: 'main' } } });
  const nws = new Workspaces(() => n.board, { root: join(n.dir, 'clones'), minFreeGb: 0 });
  const s2 = nws.prepare(n.board.state.tasks.get('t1')!, 1);
  n.board.do('orchestrator', { type: 'claim', task: 't1', ...s2 });
  sh(s2.clone, 'echo a > f1.txt && git add -A && git commit -qm a');
  const t2 = n.board.state.tasks.get('t1')!;
  n.board.do('worker:t1#1', { type: 'submit', task: 't1', attempt: 1, evidence: buildEvidence(t2, { kind: 'commit', repo: s2.clone }, s2.base, s2.clone) });
  n.board.do('reviewer:t1#1', { type: 'review', task: 't1', verdict: 'pass', reason: 'ok' });
  n.board.do('orchestrator', { type: 'accept', task: 't1' });
  await assert.rejects(() => nws.integrate(n.board.state.tasks.get('t1')!), /tracks no upstream/);
});
