// Guards the board's state machine over every reachable state of a small world (two tasks, the second depending on the first,
// up to three attempts each), not only the paths someone wrote down: accepted work was reviewed with evidence, a dependent never
// starts before its dependency is accepted, at most one live attempt, finished tasks never move, workers never approve or start
// work, and a refused command changes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan, current, type Command } from '../src/board/reduce.ts';
import { emptyState, type Actor, type BoardState } from '../src/board/types.ts';

type Step = { actor: Actor; cmd: Command };
function alphabet(s: BoardState): Step[] {
  const steps: Step[] = [{ actor: 'lead', cmd: { type: 'hold', words: 'stop' } }, { actor: 'lead', cmd: { type: 'go', words: 'go' } }];
  for (const t of ['t1', 't2']) {
    const n = s.tasks.get(t)!.attempts.length;
    if (n < 3) steps.push({ actor: 'orchestrator', cmd: { type: 'claim', task: t } });
    steps.push({ actor: 'orchestrator', cmd: { type: 'accept', task: t } },
      { actor: 'orchestrator', cmd: { type: 'send_back', task: t, reason: 'r' } }, { actor: 'orchestrator', cmd: { type: 'cancel', task: t, reason: 'r' } },
      { actor: 'system', cmd: { type: 'block', task: t, reason: 'quota', note: 'q' } }, { actor: 'system', cmd: { type: 'unblock', task: t } },
      { actor: `worker:${t}#1`, cmd: { type: 'accept', task: t } }, { actor: `worker:${t}#1`, cmd: { type: 'claim', task: t } });
    for (const k of [n - 1, n].filter(k => k >= 1)) steps.push(
      { actor: `worker:${t}#${k}`, cmd: { type: 'submit', task: t, attempt: k, evidence: { kind: 'no_change', reason: 'x' } } },
      { actor: `reviewer:${t}#${k}`, cmd: { type: 'review', task: t, verdict: 'pass', reason: 'ok' } },
      { actor: `reviewer:${t}#${k}`, cmd: { type: 'review', task: t, verdict: 'send_back', reason: 'no' } },
      { actor: 'system', cmd: { type: 'fence', task: t, attempt: k, reason: 'late' } },
      { actor: 'system', cmd: { type: 'attempt_end', task: t, attempt: k, outcome: 'failed', note: 'x' } });
  }
  const pending = [...s.deliveries.keys()].find(id => !s.acked.has(id) && s.deliveries.get(id)!.to !== 'owner');
  if (pending) steps.push({ actor: 'system', cmd: { type: 'ack', delivery: pending } }, { actor: 'system', cmd: { type: 'ack', delivery: pending } });
  return steps;
}
const key = (s: BoardState) => JSON.stringify([!!s.hold, ...[...s.tasks.values()].map(t => [t.state, t.attempts.map(a => a.state), t.review?.verdict, t.evidence?.kind]),
  Math.min(2, [...s.deliveries.keys()].filter(id => !s.acked.has(id)).length)]);
const snapshot = (s: BoardState) => JSON.stringify({ ...s, tasks: [...s.tasks], auths: [...s.auths], hold: s.hold ?? null, deliveries: [...s.deliveries], acked: [...s.acked], questions: [...s.questions], todos: [...s.todos] });

function invariants(s: BoardState) {
  for (const t of s.tasks.values()) {
    const live = t.attempts.filter(a => a.state === 'running' || a.state === 'silent');
    assert.ok(live.length <= 1, `${t.id}: more than one live attempt`);
    assert.equal(live.length === 1, t.state === 'claimed', `${t.id}: a live attempt exactly when claimed (${t.state})`);
    if (live.length) assert.equal(live[0], current(t), 'the live attempt is the newest');
    if (t.state === 'accepted') assert.ok(t.review?.verdict === 'pass' && t.evidence, `${t.id}: accepted without a passing review of evidence`);
    if (t.state === 'submitted') assert.ok(t.evidence, 'submitted without evidence');
  }
  if (s.tasks.get('t2')!.attempts.length) assert.equal(s.tasks.get('t1')!.state, 'accepted', 't2 started before t1 was accepted');
  for (const id of s.acked) assert.ok(s.deliveries.has(id));
}

test('every reachable state of a two-task world keeps the board\'s invariants', () => {
  const start = emptyState();
  let seq = 0;
  const run = (s: BoardState, actor: Actor, cmd: Command) => { const p = plan(s, actor, cmd, '2026-12-05T00:00:00.000Z', ++seq); if ('refused' in p) throw new Error(p.refused); p.commit(p.deliveries); };
  run(start, 'lead', { type: 'create', task: { id: 't1', words: 'go', title: 'one', goal: 'g' } });
  run(start, 'lead', { type: 'create', task: { id: 't2', words: 'go', title: 'two', goal: 'g', deps: ['t1'] } });
  const seen = new Set([key(start)]), queue: (BoardState | undefined)[] = [start];
  let transitions = 0, refusals = 0;
  const reached = new Set<string>();
  // One snapshot per state, taken before its commands run and compared after: accepted steps clone the state and
  // never mutate it, so any change a refused plan made is still there to be caught, without stringifying the whole
  // state (deliveries and all) once per command. The queue is walked by index, not shifted (shifting the frontier
  // array per state is quadratic), and processed states are released for the GC.
  for (let head = 0; head < queue.length; head++) {
    const s = queue[head]!, before = snapshot(s);
    queue[head] = undefined;
    for (const { actor, cmd } of alphabet(s)) {
      const p = plan(s, actor, cmd, '2026-12-05T00:00:00.000Z', s.seq + 1);
      if ('refused' in p) { refusals++; continue; }
      assert.ok(!actor.startsWith('worker:') || cmd.type === 'submit', `worker succeeded at ${cmd.type}`);
      const next = structuredClone(s); const q = plan(next, actor, cmd, '2026-12-05T00:00:00.000Z', s.seq + 1);
      if ('refused' in q) throw new Error('plan is not deterministic');
      q.commit(q.deliveries); transitions++;
      for (const id of ['t1', 't2']) if (['accepted', 'cancelled'].includes(s.tasks.get(id)!.state))
        assert.equal(JSON.stringify(next.tasks.get(id)), JSON.stringify(s.tasks.get(id)), `${id} moved after it finished (${cmd.type})`);
      if (cmd.type === 'submit') assert.equal(q.deliveries.filter(d => d.to === `reviewer:${cmd.task}`).length, 1, 'a submission wakes its reviewer once');
      invariants(next);
      for (const t of next.tasks.values()) reached.add(`${t.id}:${t.state}`);
      const k = key(next);
      if (!seen.has(k) && seen.size < 200_000) { seen.add(k); queue.push(next); }
    }
    assert.equal(snapshot(s), before, 'a refused command changed the state');
  }
  // Non-vacuity: the search really reaches every task state, including both tasks accepted.
  for (const t of ['t1', 't2']) for (const st of ['queued', 'claimed', 'submitted', 'reviewed', 'accepted', 'sent_back', 'blocked', 'cancelled']) assert.ok(reached.has(`${t}:${st}`), `never reached ${t}:${st}`);
  assert.ok(seen.size > 100 && transitions > 1000 && refusals > 1000, `explored ${seen.size} states`);
});
