// Guards the swarm board's record integrity: who may move work (identity), order and append-only replay, evidence refusal
// (an empty commit never reaches review), and that a refused command leaves the record as it was.
import { test } from 'node:test';
import { scratch } from './scratch.ts';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Board, BoardRefusal } from '../src/board/board.ts';
import { buildEvidence, covers } from '../src/board/evidence.ts';
import { projection } from '../src/board/status.ts';

const temp = () => scratch('board-');
const sha = (c: string) => c.repeat(40);
export function seeded(dir = temp()) {
  const board = new Board(dir);
  board.do('lead', { type: 'create', task: { id: 't1', words: 'build the swarm board', title: 'First', goal: 'Write it' } });
  board.do('lead', { type: 'create', task: { id: 't2', words: 'build the swarm board', title: 'Second', goal: 'Use t1', deps: ['t1'] } });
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
  refused(() => board.do('worker:t1#1', { type: 'create', task: { id: 'x', words: 'build the swarm board', title: 'x', goal: 'x' } }), /cannot assign/);
  refused(() => board.do('worker:t1#1', { type: 'claim', task: 't1' }), /cannot start/);
  board.do('orchestrator', { type: 'claim', task: 't1' });
  refused(() => board.do('worker:t1#2', { type: 'submit', task: 't1', attempt: 1, evidence: { kind: 'no_change', reason: 'x' } }), /Only the worker of this attempt/);
  board.do('worker:t1#1', { type: 'submit', task: 't1', attempt: 1, evidence: { kind: 'no_change', reason: 'x' } });
  refused(() => board.do('worker:t1#1', { type: 'review', task: 't1', verdict: 'pass', reason: 'self' }), /Only the reviewer/);
  board.do('reviewer:t1#1', { type: 'review', task: 't1', verdict: 'pass', reason: 'ok' });
  refused(() => board.do('reviewer:t1#1', { type: 'accept', task: 't1' }), /workers cannot approve/);
  refused(() => board.do('worker:t1#1', { type: 'accept', task: 't1' }), /workers cannot approve/);
  });

test('a task keeps the owner\'s exact words as provenance, with no authorization record; only the lead creates tasks', () => {
  const board = seeded();
  const t1 = new Board(board.dir).state.tasks.get('t1')!;
  assert.equal(t1.words, 'build the swarm board'); assert.equal(t1.auth, undefined); assert.equal(board.state.auths.size, 0);
  refused(() => board.do('lead', { type: 'create', task: { id: 'n', title: 'x', goal: 'x' } }), /exact words/);
  refused(() => board.do('orchestrator', { type: 'create', task: { id: 'n', words: 'keep going', title: 'x', goal: 'x' } }), /Only the lead creates/);
  refused(() => board.do('lead', { type: 'authorize', id: 'a9', words: 'x', scope: 'x', operations: ['plan'], policy: 'v1' }), /gone/);
  refused(() => board.do('lead', { type: 'create', task: { id: 'n', auth: 'a1', title: 'x', goal: 'x' } }), /gone/);
});

test('a hold exists only when the lead records it, stops creation and claims, and ends only with an explicit go', () => {
  const board = seeded();
  refused(() => board.do('orchestrator', { type: 'hold', words: 'stop' }), /Only the lead/);
  refused(() => board.do('lead', { type: 'go', words: 'go' }), /No hold/);
  board.do('lead', { type: 'hold', words: 'stop everything' });
  refused(() => board.do('orchestrator', { type: 'claim', task: 't1' }), /owner's hold/);
  refused(() => board.do('lead', { type: 'create', task: { id: 'n', words: 'more', title: 'x', goal: 'x' } }), /owner's hold/);
  refused(() => board.do('lead', { type: 'hold', words: 'again' }), /already on/);
  assert.equal(new Board(board.dir).state.hold?.words, 'stop everything', 'survives a reload');
  board.do('lead', { type: 'go', words: 'ok go on' });
  board.do('orchestrator', { type: 'claim', task: 't1' });
});

test('old numbered authorizations replay from the journal untouched and are closed once on load, by a new line', () => {
  const dir = temp(), at = '2026-12-01T00:00:00.000Z';
  const old = (seq: number, cmd: object, actor = 'lead') => JSON.stringify({ seq, at, actor, cmd, deliveries: [] });
  const text = [old(1, { type: 'authorize', id: 'a1', words: 'go', scope: 's', operations: ['build'], policy: 'v1' }),
    old(2, { type: 'authorize', id: 'a2', words: 'held one', scope: 's', operations: ['research'], policy: 'v1' }),
    old(3, { type: 'create', task: { id: 't1', words: 'build the swarm board', title: 'one', goal: 'g' } }), old(4, { type: 'auth', id: 'a2', to: 'held' })].join('\n') + '\n';
  writeFileSync(join(dir, 'board.jsonl'), text);
  const board = new Board(dir);
  assert.equal(board.state.tasks.get('t1')!.state, 'queued', 'the old task is still there');
  assert.deepEqual([...board.state.auths.values()].map(a => a.state), ['closed', 'closed']);
  const after = readFileSync(join(dir, 'board.jsonl'), 'utf8');
  assert.ok(after.startsWith(text), 'nothing already written changed (append-only)');
  assert.equal(after.slice(text.length).trim().split('\n').length, 1, 'one closing line');
  new Board(dir); assert.equal(readFileSync(join(dir, 'board.jsonl'), 'utf8'), after, 'a second load closes nothing more');
  board.do('orchestrator', { type: 'claim', task: 't1' });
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
  assert.throws(() => reader.do('lead', { type: 'hold', words: 'stop' }), /read-only/);
  assert.equal(readFileSync(board.file).length, size);
});

test('a second writer is refused rather than interleaved', () => {
  const board = seeded(), other = new Board(board.dir);
  other.do('orchestrator', { type: 'claim', task: 't1' });
  assert.throws(() => board.do('lead', { type: 'create', task: { id: 't9', words: 'build the swarm board', title: 'x', goal: 'x' } }), /Another process wrote/);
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

test('cancelling a prerequisite names its direct and transitive downstream tasks as deadlocked', () => {
  const board = seeded();
  board.do('lead', { type: 'create', task: { id: 't3', words: 'build the swarm board', title: 'Third', goal: 'Use t2', deps: ['t2'] } });
  board.do('orchestrator', { type: 'cancel', task: 't1', reason: 'Not needed.' });
  const notices = board.pending(to => to === 'orchestrator' || to === 'lead').filter(d => /deadlocked/.test(d.text));
  assert.equal(notices.length, 2, 'the orchestrator and the lead each hear once');
  for (const d of notices) assert.ok(/t2/.test(d.text) && /t3/.test(d.text), d.text);
  const view = projection(board.state, new Date());
  assert.match(view.tasks.find(t => t.id === 't2')!.owes, /deadlocked: cancelled dep t1/);
  assert.match(view.tasks.find(t => t.id === 't3')!.owes, /deadlocked: cancelled dep t1/, 'transitive cancellation is shown');
});

test('creating on a cancelled dependency is refused live, while replaying such a journal still succeeds', () => {
  const board = seeded();
  board.do('orchestrator', { type: 'cancel', task: 't1', reason: 'Not needed.' });
  refused(() => board.do('lead', { type: 'create', task: { id: 't4', words: 'build the swarm board', title: 'Fourth', goal: 'x', deps: ['t1'] } }), /dependency t1 is cancelled/);
  refused(() => board.do('lead', { type: 'create', task: { id: 't5', words: 'build the swarm board', title: 'Fifth', goal: 'x', deps: ['t2'] } }), /dependency t1 is cancelled/);

  const dir = temp(), at = '2026-12-01T00:00:00.000Z';
  const line = (seq: number, cmd: object) => JSON.stringify({ seq, at, actor: 'lead', cmd, deliveries: [] });
  writeFileSync(join(dir, 'board.jsonl'), [line(1, { type: 'create', task: { id: 't1', words: 'build the swarm board', title: 'one', goal: 'g' } }),
    line(2, { type: 'cancel', task: 't1', reason: 'gone' }),
    line(3, { type: 'create', task: { id: 't2', words: 'build the swarm board', title: 'two', goal: 'g', deps: ['t1'] } })].join('\n') + '\n');
  const replayed = new Board(dir);
  assert.equal(replayed.state.tasks.get('t2')!.state, 'queued', 'an old journal keeps its line, so replay never fails');
});

test('claiming a task whose dependency is cancelled is refused as deadlocked', () => {
  const board = seeded();
  board.do('orchestrator', { type: 'cancel', task: 't1', reason: 'Not needed.' });
  refused(() => board.do('orchestrator', { type: 'claim', task: 't2' }), /deadlocked: dependency t1 is cancelled/);
});

test('sideways questions: one at a time, only to a live attempt, no cycles, a missed deadline goes to the orchestrator once', () => {
  const board = seeded();
  board.do('lead', { type: 'create', task: { id: 't3', words: 'build the swarm board', title: 'Third', goal: 'x' } });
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
