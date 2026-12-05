// Guards landing integrity for writers: each writer works in its own clone, so concurrent commits never share an index (the
// five-helper incident) and none is empty; accepted commits land one at a time on the current target, never forced; empty
// landings, failed tests, missing push authority and merge conflicts are refused with the worker clone kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Board } from '../src/board/board.ts';
import { buildEvidence } from '../src/board/evidence.ts';
import { Workspaces } from '../src/board/workspace.ts';

const sh = (cwd: string, cmd: string) => execFileSync('bash', ['-c', cmd], { cwd, encoding: 'utf8' }).trim();
const shAsync = (cwd: string, cmd: string) => new Promise<string>((ok, no) => execFile('bash', ['-c', cmd], { cwd }, (e, out) => e ? no(e) : ok(out)));
function world(ops: ('build' | 'push' | 'research')[] = ['build', 'push'], test?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'ws-')), bare = join(dir, 'remote.git'), source = join(dir, 'source');
  sh(dir, `git init -q --bare -b main ${bare} && git init -q -b main source && cd source && git config user.email t@t && git config user.name t && echo base > base.txt && git add . && git commit -qm base && git remote add origin ${bare} && git push -q origin main`);
  const board = new Board(join(dir, 'board'));
  board.do('lead', { type: 'authorize', id: 'a1', words: 'go', scope: 's', operations: ops, policy: 'v1' });
  const ws = new Workspaces(() => board, { root: join(dir, 'clones'), minFreeGb: 0, commands: () => test ? { test } : {} });
  /** Puts a task on the board and starts its attempt in a fresh clone. */
  const start = (id: string) => {
    board.do('lead', { type: 'create', task: { id, auth: 'a1', title: id, goal: 'g', owned: ['f*'], repo: { path: source, branch: 'main', remote: 'origin' } } });
    const space = ws.prepare(board.state.tasks.get(id)!, 1);
    board.do('orchestrator', { type: 'claim', task: id, ...space });
    return space;
  };
  /** Submits the clone's HEAD, passes review and accepts. */
  const accept = (id: string) => {
    const t = board.state.tasks.get(id)!, a = t.attempts[0];
    board.do(`worker:${id}#1`, { type: 'submit', task: id, attempt: 1, evidence: buildEvidence(t, { kind: 'commit', repo: a.clone }, a.base, a.clone!) });
    board.do(`reviewer:${id}#1`, { type: 'review', task: id, verdict: 'pass', reason: 'ok' });
    board.do('orchestrator', { type: 'accept', task: id });
  };
  const remoteFiles = () => sh(dir, `git --git-dir=${bare} ls-tree --name-only main`).split('\n');
  return { dir, bare, source, board, ws, start, accept, remoteFiles };
}

test('five writers commit at once, each in its own clone and index: five non-empty commits, landed one at a time', async () => {
  const w = world(), ids = ['t1', 't2', 't3', 't4', 't5'];
  const spaces = ids.map(w.start);
  assert.equal(new Set(spaces.map(s => join(s.clone, '.git', 'index'))).size, 5);
  await Promise.all(spaces.map((s, i) => shAsync(s.clone, `echo ${i} > f${i}.txt && git add -A && git commit -qm "work ${i}"`)));
  spaces.forEach((s, i) => assert.deepEqual(sh(s.clone, 'git show --name-only --format= HEAD'), `f${i}.txt`, 'each commit holds exactly its own file'));
  ids.forEach(w.accept);
  const results = await Promise.all(ids.map(id => w.ws.integrate(w.board.state.tasks.get(id)!)));
  assert.ok(results.every(r => /^Landed/.test(r)), results.join('\n'));
  assert.deepEqual(w.remoteFiles().sort(), ['base.txt', 'f0.txt', 'f1.txt', 'f2.txt', 'f3.txt', 'f4.txt']);
  assert.ok(spaces.every(s => !existsSync(s.clone)), 'worker clones go once their commits are pushed');
  assert.ok(ids.every(id => w.board.state.tasks.get(id)!.landed));
});

test('a target that moved since the base still lands (merged and rechecked); a push without authority is refused', async () => {
  const w = world();
  const s = w.start('t1');
  sh(s.clone, 'echo a > f1.txt && git add -A && git commit -qm a');
  sh(w.dir, `git clone -q ${w.bare} other && cd other && git config user.email t@t && git config user.name t && echo o > other.txt && git add -A && git commit -qm moved && git push -q origin main`);
  w.accept('t1');
  assert.match(await w.ws.integrate(w.board.state.tasks.get('t1')!), /^Landed/);
  assert.deepEqual(w.remoteFiles().sort(), ['base.txt', 'f1.txt', 'other.txt']);
  const r = world(['build']);
  const s2 = r.start('t1'); sh(s2.clone, 'echo a > f1.txt && git add -A && git commit -qm a'); r.accept('t1');
  await assert.rejects(() => r.ws.integrate(r.board.state.tasks.get('t1')!), /does not allow pushing/);
});

test('an empty landing, failing tests and a conflict are refused; the worker clone is kept and the orchestrator told', async () => {
  const w = world();
  const s = w.start('t1');
  sh(s.clone, 'echo same > f1.txt && git add -A && git commit -qm a');
  sh(w.dir, `git clone -q ${w.bare} other && cd other && git config user.email t@t && git config user.name t && echo same > f1.txt && git add -A && git commit -qm "already there" && git push -q origin main`);
  w.accept('t1');
  await assert.rejects(() => w.ws.integrate(w.board.state.tasks.get('t1')!), /empty landings are refused/);
  assert.ok(existsSync(s.clone));
  const c = w.start('t2');
  sh(c.clone, 'echo mine > f1.txt && git add -A && git commit -qm conflict');
  w.accept('t2');
  await assert.rejects(() => w.ws.integrate(w.board.state.tasks.get('t2')!), /does not merge cleanly/);
  assert.equal(w.board.pending(to => to === 'orchestrator').filter(d => /Integration of/.test(d.text)).length, 2);
  const f = world(['build', 'push'], 'exit 3');
  const s3 = f.start('t1'); sh(s3.clone, 'echo a > f1.txt && git add -A && git commit -qm a'); f.accept('t1');
  await assert.rejects(() => f.ws.integrate(f.board.state.tasks.get('t1')!), /tests failed/);
  assert.deepEqual(f.remoteFiles(), ['base.txt']);
  assert.ok(existsSync(s3.clone) && !f.board.state.tasks.get('t1')!.landed);
});

test('an empty commit in a clone is refused at submission', () => {
  const w = world();
  const s = w.start('t1');
  sh(s.clone, 'git commit -q --allow-empty -m nothing');
  const t = w.board.state.tasks.get('t1')!;
  assert.throws(() => buildEvidence(t, { kind: 'commit', repo: s.clone }, s.base, s.clone), /empty commits are refused/);
  writeFileSync(join(s.clone, 'outside.md'), 'x'); sh(s.clone, 'git add -A && git commit -qm out');
  assert.throws(() => buildEvidence(t, { kind: 'commit', repo: s.clone }, s.base, s.clone), /outside the task's owned paths/);
});
