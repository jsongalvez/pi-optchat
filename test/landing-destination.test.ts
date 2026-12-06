// Guards the landing boundary (repo + branch + remote): a push-bound task is never recorded without a destination, a missing one is
// filled from the repository's tracked upstream or refused before recording, and a reviewed commit already on the destination is
// recorded as landed instead of escalating an empty merge. Isolated git fixtures only; no real remotes.
import { test } from 'node:test';
import { scratch } from './scratch.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

import { join } from 'node:path';
import { Board } from '../src/board/board.ts';
import { buildEvidence } from '../src/board/evidence.ts';
import { Swarm } from '../src/board/swarm.ts';
import { leadTool } from '../src/board/tools.ts';
import { Workspaces } from '../src/board/workspace.ts';

const sh = (cwd: string, cmd: string) => execFileSync('bash', ['-c', cmd], { cwd, encoding: 'utf8' }).trim();
function world(track: boolean) {
  const dir = scratch('dest-'), bare = join(dir, 'remote.git'), source = join(dir, 'source');
  sh(dir, `git init -q --bare -b main ${bare} && git init -q -b main source && cd source && git config user.email t@t && git config user.name t && echo base > base.txt && git add . && git commit -qm base && git remote add origin ${bare} && git push -q ${track ? '-u' : ''} origin main`);
  const board = new Board(join(dir, 'board'));
  const swarm = { open: () => board, userSaid: () => true, kick: () => {} } as any;
  const create = async (id: string, extra: Record<string, unknown> = {}) => (await (leadTool(() => swarm) as any).execute('x', { action: 'task', words: 'go', task: id, title: id, goal: 'g', owned: 'f*', repo: source, ...extra })).content[0].text as string;
  return { dir, bare, source, board, swarm, create };
}

test('a repository task without a destination is filled from the tracked upstream, or refused before anything is recorded', async () => {
  const w = world(true);
  await w.create('t1');
  assert.deepEqual(w.board.state.tasks.get('t1')!.repo, { path: w.source, branch: 'main', remote: 'origin' });
  const n = world(false);
  assert.match(await n.create('t1'), /Refused: .*tracks no upstream/);
  assert.equal(n.board.state.tasks.size, 0, 'a refused task is not recorded');
  await n.create('t2', { remote: 'origin' }); // a named destination needs no upstream
  assert.equal(n.board.state.tasks.get('t2')!.repo!.remote, 'origin');
  assert.match(await n.create('t3', { remote: 'nowhere' }), /Refused: .*no remote nowhere/);
  const m = world(true); // several merge values: git @{upstream} says origin/other, a bare read would say local
  sh(m.source, 'git branch -m local && git config branch.local.remote origin && git config --unset-all branch.local.merge; git config --add branch.local.merge refs/heads/other && git config --add branch.local.merge refs/heads/local');
  assert.match(await m.create('t1'), /Refused: .*several upstream branches/);
  assert.equal(m.board.state.tasks.size, 0);
});

test('integrate fills a legacy task without a remote, and records a commit already on the destination as landed without merging or pushing', async () => {
  const w = world(true);
  w.board.do('lead', { type: 'create', task: { id: 't1', words: 'go', title: 't1', goal: 'g', owned: ['f*'], repo: { path: w.source, branch: 'main' } } });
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
  const n = world(false);
  n.board.do('lead', { type: 'create', task: { id: 't1', words: 'go', title: 't1', goal: 'g', owned: ['f*'], repo: { path: n.source, branch: 'main' } } });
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

test('the same patch under another sha lands at the destination commit with no merge or push; mark_landed records verified by-hand work with a reason and refuses work that is not there', async () => {
  // Cherry-picked by hand onto the destination: integrate records it landed at that commit instead of escalating an empty merge.
  const w = world(true);
  w.board.do('lead', { type: 'create', task: { id: 't1', words: 'go', title: 't1', goal: 'g', owned: ['f*'], repo: { path: w.source, branch: 'main', remote: 'origin' } } });
  const ws = new Workspaces(() => w.board, { root: join(w.dir, 'clones'), minFreeGb: 0 });
  const space = ws.prepare(w.board.state.tasks.get('t1')!, 1);
  w.board.do('orchestrator', { type: 'claim', task: 't1', ...space });
  sh(space.clone, 'echo a > f1.txt && git add -A && git commit -qm a');
  const sha = sh(space.clone, 'git rev-parse HEAD');
  const hand = join(w.dir, 'by-hand');
  sh(w.dir, `git clone -q ${w.bare} ${hand} && cd ${hand} && git config user.email t@t && git config user.name t && echo other > other.txt && git add . && git commit -qm other && git fetch -q ${space.clone} ${sha} && git cherry-pick ${sha} && git push -q origin main`);
  const there = sh(hand, 'git rev-parse HEAD');
  assert.notEqual(there, sha);
  const t = w.board.state.tasks.get('t1')!;
  w.board.do('worker:t1#1', { type: 'submit', task: 't1', attempt: 1, evidence: buildEvidence(t, { kind: 'commit', repo: space.clone }, space.base, space.clone) });
  w.board.do('reviewer:t1#1', { type: 'review', task: 't1', verdict: 'pass', reason: 'ok' });
  w.board.do('orchestrator', { type: 'accept', task: 't1' });
  assert.match(await ws.integrate(w.board.state.tasks.get('t1')!), /already on origin\/main: recorded as landed/);
  assert.equal(w.board.state.tasks.get('t1')!.landed, there, 'landed at the commit on the destination, not the worker sha');
  assert.match(w.board.state.tasks.get('t1')!.landedReason ?? '', /already on origin\/main/);
  assert.equal(sh(w.dir, `git --git-dir=${w.bare} rev-parse main`), there, 'nothing merged or pushed');
  assert.equal(w.board.pending(to => to === 'orchestrator').filter(x => /Integration of/.test(x.text)).length, 0, 'nothing escalated');
  // By hand: accepted work verified on the local branch is marked landed with a recorded reason; work not there is refused.
  const m = world(true);
  const swarm = new Swarm({ profileDirectory: m.dir, warn: () => {}, lead: async () => {} } as never);
  try {
    const board = swarm.open();
    const mws = new Workspaces(() => board, { root: join(m.dir, 'clones'), minFreeGb: 0 });
    const accepted = (id: string, landByHand: boolean) => {
      board.do('lead', { type: 'create', task: { id, words: 'go', title: id, goal: 'g', owned: ['f*'], repo: { path: m.source, branch: 'main', remote: 'origin' } } });
      const sp = mws.prepare(board.state.tasks.get(id)!, 1);
      board.do('orchestrator', { type: 'claim', task: id, ...sp });
      sh(sp.clone, `echo ${id} > f-${id}.txt && git add -A && git commit -qm ${id}`);
      const commit = sh(sp.clone, 'git rev-parse HEAD');
      if (landByHand) sh(m.source, `git config receive.denyCurrentBranch updateInstead && git -C ${sp.clone} push -q ${m.source} HEAD:refs/heads/main`);
      const task = board.state.tasks.get(id)!;
      board.do(`worker:${id}#1`, { type: 'submit', task: id, attempt: 1, evidence: buildEvidence(task, { kind: 'commit', repo: sp.clone }, sp.base, sp.clone) });
      board.do(`reviewer:${id}#1`, { type: 'review', task: id, verdict: 'pass', reason: 'ok' });
      board.do('orchestrator', { type: 'accept', task: id });
      return commit;
    };
    const byHand = accepted('t2', true);
    accepted('t3', false);
    assert.throws(() => swarm.markLanded('t2', '', 'lead'), /needs a recorded reason/);
    assert.throws(() => swarm.markLanded('t3', 'landed by hand', 'orchestrator'), /is not on main/);
    assert.equal(board.state.tasks.get('t3')!.landed, undefined, 'a commit that is not there is not recorded landed');
    const lead = leadTool(() => swarm) as any;
    const marked = (await lead.execute('x', { action: 'mark_landed', task: 't2', reason: 'pushed by hand to local main' })).content[0].text as string;
    assert.match(marked, /marked landed/);
    assert.equal(board.state.tasks.get('t2')!.landed, byHand);
    assert.equal(board.state.tasks.get('t2')!.landedReason, 'pushed by hand to local main');
    assert.equal(sh(m.dir, `git --git-dir=${m.bare} rev-list --count main`), '1', 'marking landed pushed nothing');
    // The journal replay agrees: reopening the board keeps the reason.
    assert.equal(new Board(board.dir).state.tasks.get('t2')!.landedReason, 'pushed by hand to local main');
  } finally { await swarm.close(); }
});

test('mark_landed records work rebased by hand with edits when the named sha is on the branch and touches every accepted file; an unrelated named sha is refused', async () => {
  const m = world(true);
  const swarm = new Swarm({ profileDirectory: m.dir, warn: () => {}, lead: async () => {} } as never);
  try {
    const board = swarm.open();
    const mws = new Workspaces(() => board, { root: join(m.dir, 'clones'), minFreeGb: 0 });
    const accepted = (id: string) => {
      board.do('lead', { type: 'create', task: { id, words: 'go', title: id, goal: 'g', owned: ['f*'], repo: { path: m.source, branch: 'main', remote: 'origin' } } });
      const sp = mws.prepare(board.state.tasks.get(id)!, 1);
      board.do('orchestrator', { type: 'claim', task: id, ...sp });
      sh(sp.clone, `echo worker > f-${id}.txt && git add -A && git commit -qm ${id}`);
      const task = board.state.tasks.get(id)!;
      board.do(`worker:${id}#1`, { type: 'submit', task: id, attempt: 1, evidence: buildEvidence(task, { kind: 'commit', repo: sp.clone }, sp.base, sp.clone) });
      board.do(`reviewer:${id}#1`, { type: 'review', task: id, verdict: 'pass', reason: 'ok' });
      board.do('orchestrator', { type: 'accept', task: id });
    };
    accepted('t4');
    // An unrelated commit reaches local main first: an ancestor of the tip later, but it touches no accepted file.
    sh(m.source, 'echo other > other.txt && git add other.txt && git commit -qm other');
    const unrelated = sh(m.source, 'git rev-parse HEAD');
    // The lead rebases t4 by hand with an edit (a conflict fix): same file, different patch, so patch-id cannot find it.
    sh(m.source, 'printf "worker\\nby-hand fix\\n" > f-t4.txt && git add f-t4.txt && git commit -qm t4-rebased');
    const rebased = sh(m.source, 'git rev-parse HEAD');
    assert.throws(() => swarm.markLanded('t4', 'landed by hand', 'lead'), /is not on main/, 'the edited patch is neither the same commit nor the same patch');
    assert.throws(() => swarm.markLanded('t4', `rebased as ${unrelated}`, 'lead'), /is not on main/, 'an unrelated named sha (ancestor, wrong files) is refused');
    assert.throws(() => swarm.markLanded('t4', 'rebased by hand', 'lead', 'not-a-sha'), /is not on main/, 'a named non-sha is refused');
    assert.equal(board.state.tasks.get('t4')!.landed, undefined, 'a refused named sha records nothing');
    const marked = swarm.markLanded('t4', `rebased as ${rebased.slice(0, 10)}`, 'lead');
    assert.match(marked, /marked landed/);
    assert.equal(board.state.tasks.get('t4')!.landed, rebased, 'recorded at the full rebased sha the short reason named');
    assert.match(board.state.tasks.get('t4')!.landedReason ?? '', /rebased as/);
    assert.equal(sh(m.dir, `git --git-dir=${m.bare} rev-list --count main`), '1', 'marking landed pushed nothing');
    // The same by an explicit sha on the lead tool: unrelated refused, the rebased commit recorded.
    accepted('t5');
    sh(m.source, 'printf "worker\\nby-hand fix\\n" > f-t5.txt && git add f-t5.txt && git commit -qm t5-rebased');
    const rebased5 = sh(m.source, 'git rev-parse HEAD');
    const lead = leadTool(() => swarm) as any;
    assert.match((await lead.execute('x', { action: 'mark_landed', task: 't5', reason: 'rebased by hand', sha: unrelated })).content[0].text as string, /Refused: .*is not on main/);
    assert.equal(board.state.tasks.get('t5')!.landed, undefined);
    assert.match((await lead.execute('x', { action: 'mark_landed', task: 't5', reason: 'rebased by hand', sha: rebased5 })).content[0].text as string, /marked landed/);
    assert.equal(board.state.tasks.get('t5')!.landed, rebased5);
  } finally { await swarm.close(); }
});
