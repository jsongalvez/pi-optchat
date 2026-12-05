// Guards the swarm board's record integrity: who may move work (identity), order and append-only replay, evidence refusal
// (an empty commit never reaches review), and that a refused command leaves the record as it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Board, BoardRefusal } from '../src/board/board.ts';
import { buildEvidence, covers } from '../src/board/evidence.ts';
import { projection, statusText } from '../src/board/status.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'board-'));
const sha = (c: string) => c.repeat(40);
export function seeded(dir = temp()) {
  const board = new Board(dir);
  board.do('lead', { type: 'authorize', id: 'a1', words: 'build the swarm board', scope: 'pi-optchat swarm', operations: ['research', 'build'], policy: 'v1' });
  board.do('lead', { type: 'create', task: { id: 't1', auth: 'a1', title: 'First', goal: 'Write it' } });
  board.do('lead', { type: 'create', task: { id: 't2', auth: 'a1', title: 'Second', goal: 'Use t1', deps: ['t1'] } });
  return board;
}
const refused = (fn: () => unknown, pattern: RegExp) => assert.throws(fn, (e: unknown) => e instanceof BoardRefusal && pattern.test(e.message));

test('a task moves queued → claimed → submitted → reviewed → accepted, and only then releases its dependent', () => {
  const board = seeded();
  refused(() => board.do('orchestrator', { type: 'claim', task: 't2' }), /waits for t1/);
  board.do('orchestrator', { type: 'claim', task: 't1' });
  board.do('worker:t1#1', { type: 'submit', task: 't1', attempt: 1, evidence: { kind: 'no_change', reason: 'Already done upstream.' } });
  const review = board.pending(to => to === 'reviewer:t1');
  assert.equal(review.length, 1, 'submission wakes the assigned reviewer through one durable item');
  board.do('reviewer:t1#1', { type: 'review', task: 't1', verdict: 'pass', reason: 'Checked.' });
  assert.equal(board.state.tasks.get('t1')!.state, 'reviewed');
  refused(() => board.do('orchestrator', { type: 'claim', task: 't2' }), /waits for t1/);
  board.do('orchestrator', { type: 'accept', task: 't1' });
  assert.ok(board.pending(to => to === 'orchestrator').some(d => d.kind === 'ready' && d.task === 't2'));
  board.do('orchestrator', { type: 'claim', task: 't2' });
});

test('identity: workers cannot assign, approve, review others or submit for another attempt', () => {
  const board = seeded();
  refused(() => board.do('worker:t1#1', { type: 'create', task: { id: 'x', auth: 'a1', title: 'x', goal: 'x' } }), /cannot assign/);
  refused(() => board.do('worker:t1#1', { type: 'claim', task: 't1' }), /cannot start/);
  board.do('orchestrator', { type: 'claim', task: 't1' });
  refused(() => board.do('worker:t1#2', { type: 'submit', task: 't1', attempt: 1, evidence: { kind: 'no_change', reason: 'x' } }), /Only the worker of this attempt/);
  board.do('worker:t1#1', { type: 'submit', task: 't1', attempt: 1, evidence: { kind: 'no_change', reason: 'x' } });
  refused(() => board.do('worker:t1#1', { type: 'review', task: 't1', verdict: 'pass', reason: 'self' }), /Only the reviewer/);
  board.do('reviewer:t1#1', { type: 'review', task: 't1', verdict: 'pass', reason: 'ok' });
  refused(() => board.do('reviewer:t1#1', { type: 'accept', task: 't1' }), /workers cannot approve/);
  refused(() => board.do('worker:t1#1', { type: 'accept', task: 't1' }), /workers cannot approve/);
  refused(() => board.do('orchestrator', { type: 'authorize', id: 'a2', words: 'x', scope: 'x', operations: ['plan'], policy: 'v1' }), /Only the lead/);
});

test('the orchestrator plans new work only under an authorization that says the owner asked for it', () => {
  const board = seeded();
  refused(() => board.do('orchestrator', { type: 'create', task: { id: 't3', auth: 'a1', title: 'More', goal: 'More' } }), /does not let the orchestrator plan/);
  board.do('lead', { type: 'authorize', id: 'a2', words: "I'm going to sleep, keep going", scope: 'pi-optchat swarm', operations: ['research', 'plan'], policy: 'v1' });
  board.do('orchestrator', { type: 'create', task: { id: 't3', auth: 'a2', title: 'More', goal: 'More' } });
  refused(() => board.do('orchestrator', { type: 'create', task: { id: 't4', auth: 'a2', title: 'Write', goal: 'x', repo: { path: '/r', branch: 'main' } } }), /does not cover writing/);
});

test('the authorization keeps the owner\'s words and scope; hold stops claims, cancel ends its tasks', () => {
  const board = seeded();
  board.do('lead', { type: 'auth', id: 'a1', to: 'held' });
  refused(() => board.do('orchestrator', { type: 'claim', task: 't1' }), /not active/);
  board.do('lead', { type: 'auth', id: 'a1', to: 'active' });
  board.do('orchestrator', { type: 'claim', task: 't1' });
  board.do('lead', { type: 'auth', id: 'a1', to: 'cancelled' });
  assert.equal(board.state.tasks.get('t1')!.state, 'cancelled');
  assert.equal(board.state.tasks.get('t1')!.attempts[0].state, 'fenced');
  refused(() => board.do('lead', { type: 'auth', id: 'a1', to: 'active' }), /final/);
  const auth = new Board(board.dir).state.auths.get('a1')!;
  assert.equal(auth.words, 'build the swarm board'); assert.equal(auth.scope, 'pi-optchat swarm');
});

test('a fenced or superseded attempt\'s late result is refused; a send-back starts a fresh attempt', () => {
  const board = seeded();
  board.do('orchestrator', { type: 'claim', task: 't1' });
  board.do('system', { type: 'fence', task: 't1', attempt: 1, reason: 'deadline passed' });
  refused(() => board.do('worker:t1#1', { type: 'submit', task: 't1', attempt: 1, evidence: { kind: 'no_change', reason: 'late' } }), /fenced/);
  board.do('orchestrator', { type: 'claim', task: 't1' });
  refused(() => board.do('worker:t1#1', { type: 'submit', task: 't1', attempt: 1, evidence: { kind: 'no_change', reason: 'late' } }), /superseded/);
  board.do('worker:t1#2', { type: 'submit', task: 't1', attempt: 2, evidence: { kind: 'no_change', reason: 'x' } });
  board.do('reviewer:t1#2', { type: 'review', task: 't1', verdict: 'send_back', reason: 'Missing tests.' });
  assert.equal(board.state.tasks.get('t1')!.state, 'sent_back');
  refused(() => board.do('orchestrator', { type: 'accept', task: 't1' }), /only reviewed work/);
  board.do('orchestrator', { type: 'claim', task: 't1' });
  assert.equal(board.state.tasks.get('t1')!.attempts.length, 3);
});

test('a refused command writes nothing and changes nothing', () => {
  const board = seeded();
  const before = readFileSync(board.file, 'utf8'), view = JSON.stringify(projection(board.state, new Date(0)));
  refused(() => board.do('orchestrator', { type: 'accept', task: 't1' }), /only reviewed/);
  refused(() => board.do('worker:t1#1', { type: 'submit', task: 't1', attempt: 1, evidence: { kind: 'commit', repo: '/r', base: sha('a'), sha: sha('a'), files: ['x'] } }), /No attempt/);
  assert.equal(readFileSync(board.file, 'utf8'), before);
  assert.equal(JSON.stringify(projection(board.state, new Date(0))), view);
});

test('replay: a reopened board equals the live one; a torn last line is cut; damage or reordering inside refuses to open', () => {
  const board = seeded();
  board.do('orchestrator', { type: 'claim', task: 't1' });
  const live = JSON.stringify(projection(board.state, new Date(0)));
  assert.equal(JSON.stringify(projection(new Board(board.dir).state, new Date(0))), live);
  appendFileSync(board.file, '{"seq":99,"at":"');
  const warnings: string[] = [];
  assert.equal(JSON.stringify(projection(new Board(board.dir, { warn: w => warnings.push(w) }).state, new Date(0))), live);
  assert.match(warnings[0], /torn last line/);
  const lines = readFileSync(board.file, 'utf8').split('\n');
  writeFileSync(board.file, [lines[0], 'garbage', ...lines.slice(2)].join('\n'));
  assert.throws(() => new Board(board.dir), /damaged/);
  writeFileSync(board.file, [lines[1], lines[0], ...lines.slice(2)].join('\n'));
  assert.throws(() => new Board(board.dir), /out of order/);
});

test('a read-only reader (status, Rex tab) neither repairs nor writes', () => {
  const board = seeded();
  appendFileSync(board.file, '{"torn');
  const size = readFileSync(board.file).length, reader = new Board(board.dir, { readOnly: true });
  assert.equal(reader.state.tasks.size, 2);
  assert.throws(() => reader.do('lead', { type: 'auth', id: 'a1', to: 'held' }), /read-only/);
  assert.equal(readFileSync(board.file).length, size);
});

test('a second writer is refused rather than interleaved', () => {
  const board = seeded(), other = new Board(board.dir);
  other.do('orchestrator', { type: 'claim', task: 't1' });
  assert.throws(() => board.do('lead', { type: 'create', task: { id: 't9', auth: 'a1', title: 'x', goal: 'x' } }), /Another process wrote/);
});

test('acknowledging is idempotent; owner to-dos are not acknowledged but resolved', () => {
  const board = seeded();
  board.do('orchestrator', { type: 'todo', text: 'Owner: approve the push to main' });
  board.do('orchestrator', { type: 'escalate', text: 'Need the lead' });
  const [item] = board.pending(to => to === 'lead');
  assert.equal(board.ack(item.id), true);
  assert.equal(board.ack(item.id), false);
  refused(() => board.do('system', { type: 'ack', delivery: item.id }), /already received/);
  const [todo] = projection(board.state, new Date()).todos;
  refused(() => board.do('system', { type: 'ack', delivery: todo.id }), /resolved/);
  refused(() => board.do('orchestrator', { type: 'resolve', todo: todo.id, note: 'x' }), /Only the lead/);
  board.do('lead', { type: 'resolve', todo: todo.id, note: 'Owner said yes' });
  assert.equal(projection(board.state, new Date()).todos.length, 0);
  assert.match(statusText(projection(board.state, new Date())), /Tasks:/);
});

function repo() {
  const dir = temp(), run = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
  run('init', '-q', '-b', 'main'); run('config', 'user.email', 't@t'); run('config', 'user.name', 't');
  writeFileSync(join(dir, 'a.txt'), 'a\n'); run('add', '.'); run('commit', '-qm', 'base');
  return { dir, run, head: () => run('rev-parse', 'HEAD') };
}
test('evidence: an empty commit, a commit off the assigned base and out-of-scope files are refused; files come from git', () => {
  const r = repo(), base = r.head();
  r.run('commit', '-q', '--allow-empty', '-m', 'empty');
  assert.throws(() => buildEvidence({ owned: [], derived: [] }, { kind: 'commit', repo: r.dir }, base, r.dir), /empty commits are refused/);
  writeFileSync(join(r.dir, 'b.txt'), 'b\n'); writeFileSync(join(r.dir, 'README.md'), 'derived\n'); r.run('add', '.'); r.run('commit', '-qm', 'work');
  const e = buildEvidence({ owned: ['b.txt'], derived: ['README.md'] }, { kind: 'commit', repo: r.dir }, base, r.dir);
  assert.deepEqual(e.kind === 'commit' && e.files.sort(), ['README.md', 'b.txt']);
  assert.throws(() => buildEvidence({ owned: ['src/'], derived: [] }, { kind: 'commit', repo: r.dir }, base, r.dir), /outside the task's owned paths: README.md, b.txt/);
  assert.throws(() => buildEvidence({ owned: [], derived: [] }, { kind: 'commit', repo: r.dir }, sha('0'), r.dir), /does not build on the assigned base/);
  writeFileSync(join(r.dir, 'empty.md'), '');
  assert.throws(() => buildEvidence({ owned: [], derived: [] }, { kind: 'file', path: 'empty.md' }, undefined, r.dir), /empty/);
  assert.throws(() => buildEvidence({ owned: [], derived: [] }, { kind: 'no_change', reason: ' ' }, undefined, r.dir), /reason/);
  const board = seeded();
  board.do('orchestrator', { type: 'claim', task: 't1', base: sha('c') });
  refused(() => board.do('worker:t1#1', { type: 'submit', task: 't1', attempt: 1, evidence: e }), /not the assigned base/);
  assert.ok(covers('src/**/*.ts', 'src/a/b.ts') && covers('evals/results/*', 'evals/results/x.json') && !covers('src/*.ts', 'src/a/b.ts'));
});

test('sideways questions: one at a time, only to a live attempt, no cycles, a missed deadline goes to the orchestrator once', () => {
  const board = seeded();
  board.do('lead', { type: 'create', task: { id: 't3', auth: 'a1', title: 'Third', goal: 'x' } });
  board.do('orchestrator', { type: 'claim', task: 't1' });
  const soon = new Date(Date.now() + 60_000).toISOString();
  refused(() => board.do('worker:t1#1', { type: 'ask', id: 'q1', task: 't1', attempt: 1, to: 't3', text: 'x?', deadline: soon }), /no live worker/);
  board.do('orchestrator', { type: 'claim', task: 't3' });
  board.do('worker:t1#1', { type: 'ask', id: 'q1', task: 't1', attempt: 1, to: 't3', text: 'Which file?', deadline: soon });
  refused(() => board.do('worker:t1#1', { type: 'ask', id: 'q2', task: 't1', attempt: 1, to: 't3', text: 'And?', deadline: soon }), /One open question/);
  refused(() => board.do('worker:t3#1', { type: 'ask', id: 'q3', task: 't3', attempt: 1, to: 't1', text: 'Back?', deadline: soon }), /already waiting/);
  refused(() => board.do('worker:t1#1', { type: 'answer', question: 'q1', text: 'self' }), /Only the asked/);
  refused(() => board.do('system', { type: 'expire', question: 'q1' }), /not passed/);
  board.do('worker:t3#1', { type: 'answer', question: 'q1', text: 'a.txt' });
  assert.ok(board.pending(to => to === 'worker:t1#1').some(d => d.kind === 'answer'));
  const past = new Board(board.dir, { now: () => new Date(Date.now() - 120_000) });
  past.do('worker:t1#1', { type: 'ask', id: 'q4', task: 't1', attempt: 1, to: 't3', text: 'Late?', deadline: new Date(Date.now() - 60_000).toISOString() });
  const later = new Board(board.dir);
  later.do('system', { type: 'expire', question: 'q4' });
  refused(() => later.do('system', { type: 'expire', question: 'q4' }), /No open question/);
  assert.equal(later.pending(to => to === 'orchestrator').filter(d => /missed its deadline/.test(d.text)).length, 1);
});
