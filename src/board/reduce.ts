/** The board's whole transition table, in one place: every command, who may give it, from which states, and what it changes and
 * delivers. Pure: `plan` checks a command against the state and returns either a refusal or the deliveries it creates plus a
 * `commit` that applies it; nothing changes before `commit`. The journal stores each accepted command with its deliveries, and
 * replay runs the same table, so a line the table refuses on replay means the journal is damaged. */
import { BLOCK_REASONS, OPERATIONS, type Actor, type Attempt, type BlockReason, type BoardState, type Delivery, type DeliveryKind, type Evidence,
  type Operation, type Recipient, type RepoSpec, type RunSpec, type Task } from './types.ts';

/** `words`: the owner's exact words, kept on the task as provenance (no numbered record). `auth` only appears in old journals. */
export type TaskSpec = Pick<Task, 'id' | 'title' | 'goal'> & Partial<Pick<Task, 'reviewer' | 'worker' | 'deps' | 'owned' | 'derived' | 'skill' | 'capUsd' | 'words' | 'auth'>> & { repo?: RepoSpec };
export type Command =
  // Replay-only: old journals hold numbered authorizations. A live board refuses them; `close_legacy` closes what is left, once.
  | { type: 'authorize'; id: string; words: string; scope: string; operations: Operation[]; policy: string }
  | { type: 'auth'; id: string; to: 'active' | 'held' | 'cancelled' | 'superseded'; by?: string }
  | { type: 'close_legacy' }
  | { type: 'hold'; words: string }
  | { type: 'go'; words: string }
  | { type: 'pause'; task: string; attempt: number; service: string; note: string; until?: string }
  | { type: 'resume'; task: string; attempt: number }
  | { type: 'create'; task: TaskSpec }
  | { type: 'claim'; task: string; base?: string; clone?: string }
  | { type: 'bind'; task: string; attempt: number; run: string }
  | { type: 'progress'; task: string; attempt: number }
  | { type: 'silent'; task: string; attempt: number }
  | { type: 'attempt_end'; task: string; attempt: number; outcome: 'finished' | 'failed'; note: string }
  | { type: 'fence'; task: string; attempt: number; reason: string }
  | { type: 'submit'; task: string; attempt: number; evidence: Evidence; note?: string }
  | { type: 'review'; task: string; verdict: 'pass' | 'send_back'; reason: string }
  | { type: 'accept'; task: string }
  | { type: 'send_back'; task: string; reason: string }
  | { type: 'block'; task: string; reason: BlockReason; note: string }
  | { type: 'unblock'; task: string }
  | { type: 'cancel'; task: string; reason: string }
  | { type: 'ask'; id: string; task: string; attempt: number; to: string; text: string; deadline: string }
  | { type: 'answer'; question: string; text: string }
  | { type: 'expire'; question: string }
  | { type: 'ack'; delivery: string }
  | { type: 'reroute'; delivery: string; reason: string }
  | { type: 'todo'; text: string; task?: string }
  | { type: 'resolve'; todo: string; note: string }
  | { type: 'escalate'; text: string; task?: string }
  | { type: 'landed'; task: string; sha: string; reason?: string }
  | { type: 'message'; task: string; attempt: number; text: string }
  | { type: 'guide'; task: string; text: string }
  | { type: 'notice'; text: string; task?: string };
export type CommandType = Command['type'];
export interface BoardEvent { seq: number; at: string; actor: Actor; cmd: Command; deliveries: Delivery[] }
export type Plan = { refused: string } | { deliveries: Delivery[]; commit: (deliveries: Delivery[]) => void };

const TERMINAL = new Set(['accepted', 'cancelled']);
const LIVE_ATTEMPT = new Set(['running', 'silent', 'paused']);
export const isTerminal = (task: Task) => TERMINAL.has(task.state);
export const workerActor = (task: string, n: number): Actor => `worker:${task}#${n}`;
export const reviewerActor = (task: string, n: number): Actor => `reviewer:${task}#${n}`;
export const current = (task: Task): Attempt | undefined => task.attempts.at(-1);
const relay = (actor: Actor) => actor === 'orchestrator' || actor === 'lead';
const text = (s: unknown, max = 20_000) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
/** Dependencies accepted: an ordinary downstream task never sees unaccepted work. */
export const ready = (state: BoardState, task: Task) => task.deps.every(d => state.tasks.get(d)?.state === 'accepted');

/** Dependency IDs, direct or transitive, that are cancelled: this task can never be ready, however long it waits. */
function cancelledDeps(state: BoardState, deps: string[]): string[] {
  const dead = new Set<string>(), seen = new Set<string>();
  const walk = (id: string) => {
    if (seen.has(id)) return; // A cycle must not spin forever.
    seen.add(id);
    const dep = state.tasks.get(id);
    if (!dep) return;
    if (dep.state === 'cancelled') { dead.add(id); return; }
    for (const d of dep.deps) walk(d);
  };
  for (const d of deps) walk(d);
  return [...dead];
}
/** The cancelled dependencies, direct or transitive, that leave `task` permanently queued. */
export const deadlockedDeps = (state: BoardState, task: Task): string[] => cancelledDeps(state, task.deps);
/** Non-terminal tasks that depend on `id` directly or through other tasks (cycle-safe). */
function dependents(state: BoardState, id: string): Task[] {
  const waits = (deps: string[], seen: Set<string>): boolean => deps.some(d => {
    if (d === id) return true;
    if (seen.has(d)) return false;
    seen.add(d);
    return waits(state.tasks.get(d)?.deps ?? [], seen);
  });
  return [...state.tasks.values()].filter(t => t.id !== id && !isTerminal(t) && waits(t.deps, new Set()));
}

/** Checks the evidence's shape; evidence.ts checks it against the repository or file before the command is given. */
export function evidenceRefusal(e: Evidence | undefined): string | undefined {
  if (!e || typeof e !== 'object') return 'Submission needs evidence: a commit, a file, or a no-change verdict.';
  if (e.kind === 'commit') return /^[0-9a-f]{40}$/.test(e.sha) && /^[0-9a-f]{40}$/.test(e.base) && text(e.repo) && Array.isArray(e.files) && e.files.length > 0
    ? e.sha === e.base ? 'The commit is its own base: nothing was committed.' : undefined : 'Commit evidence needs a full sha, its base and at least one changed file.';
  if (e.kind === 'file') return text(e.path) && /^[0-9a-f]{64}$/.test(e.sha256) && Number.isSafeInteger(e.bytes) && e.bytes > 0 ? undefined : 'File evidence needs a path, a sha256 and a non-empty file.';
  if (e.kind === 'no_change') return text(e.reason, 4000) ? undefined : 'A no-change verdict needs its reason.';
  return 'Unknown evidence kind.';
}

/** Plans one command. Any refusal leaves the state as it was. */
export function plan(state: BoardState, actor: Actor, cmd: Command, at: string, seq: number, replay = false): Plan {
  const no = (refused: string): Plan => ({ refused });
  const out: Delivery[] = [];
  const send = (to: Recipient, kind: DeliveryKind, body: string, task?: string) =>
    out.push({ id: `d${seq}.${out.length + 1}`, to, kind, text: body, from: actor, ...task ? { task } : {} });
  const ok = (commit: (deliveries: Delivery[]) => void = () => {}): Plan => ({ deliveries: out, commit: deliveries => {
    commit(deliveries);
    for (const d of deliveries) {
      state.deliveries.set(d.id, { ...d, at });
      if (d.to === 'owner') state.todos.set(d.id, { text: d.text, at, ...d.task ? { task: d.task } : {} });
    }
    state.seq = seq;
  } });
  const getTask = (id: string) => state.tasks.get(id);
  const heldNote = () => state.hold ? `The owner's hold is on (${state.hold.words.slice(0, 120)}); nothing new starts until the lead records his go.` : undefined;
  /** Ends whatever attempt is live, so nothing it submits later is taken. */
  const fenceLive = (task: Task) => { const a = current(task); if (a && LIVE_ATTEMPT.has(a.state)) a.state = 'fenced'; };
  switch (cmd.type) {
    case 'authorize': case 'auth': {
      if (!replay) return no('Numbered authorizations are gone: a task carries the owner\'s words, and a hold is recorded with hold.');
      return ok(() => {
        if (cmd.type === 'authorize') { state.auths.set(cmd.id, { id: cmd.id, words: cmd.words, scope: cmd.scope, operations: [...new Set(cmd.operations)], policy: cmd.policy, at, state: 'active' }); return; }
        const auth = state.auths.get(cmd.id); if (!auth) return;
        auth.state = cmd.to; if (cmd.to === 'superseded') auth.supersededBy = cmd.by;
        if (cmd.to === 'cancelled' || cmd.to === 'superseded') for (const t of state.tasks.values()) if (t.auth === cmd.id && !isTerminal(t)) { fenceLive(t); t.state = 'cancelled'; }
      });
    }
    case 'close_legacy': {
      if (actor !== 'system') return no('Only OptChat code closes old authorization records.');
      if (![...state.auths.values()].some(x => x.state === 'active' || x.state === 'held')) return no('No old authorization is open.');
      return ok(() => { for (const x of state.auths.values()) if (x.state === 'active' || x.state === 'held') x.state = 'closed'; });
    }
    case 'hold': case 'go': {
      if (actor !== 'lead') return no('Only the lead records the owner\'s hold or go.');
      if (!text(cmd.words)) return no('A hold or go carries the owner\'s exact words.');
      if (cmd.type === 'hold' ? state.hold : !state.hold) return no(cmd.type === 'hold' ? 'The owner\'s hold is already on.' : 'No hold is on.');
      return ok(() => { if (cmd.type === 'hold') state.hold = { words: cmd.words, at }; else delete state.hold; });
    }
    case 'create': {
      const spec = cmd.task;
      if (actor !== 'lead' && !(replay && actor === 'orchestrator')) return no('Only the lead creates tasks; workers and the orchestrator cannot assign work.');
      if (spec.auth && !replay) return no('Numbered authorizations are gone: give the owner\'s exact words as provenance.');
      if (!spec.auth && !text(spec.words)) return no('A task needs the owner\'s exact words as its provenance.');
      if (!replay && heldNote()) return no(heldNote()!);
      if (!ID.test(spec.id) || state.tasks.has(spec.id)) return no(`Task ID ${spec.id} is invalid or taken.`);
      if (!text(spec.title, 200) || !text(spec.goal)) return no('A task needs a title and a goal.');
      const deps = spec.deps ?? [];
      if (deps.some(d => !state.tasks.has(d))) return no('Every dependency must be an existing task.');
      if (spec.capUsd !== undefined && !(spec.capUsd >= 0)) return no('A spend cap must be a non-negative number.');
      // A live create may not build on cancelled work; replay must still accept old journals that did.
      if (!replay) {
        const dead = cancelledDeps(state, deps);
        if (dead.length) return no(`Task ${spec.id} cannot start: its dependency ${dead.join(', ')} is cancelled. Cancel or recreate ${dead.length > 1 ? 'them' : 'it'}.`);
      }
      if (deps.every(d => state.tasks.get(d)?.state === 'accepted')) send('orchestrator', 'ready', `${spec.id} is ready to start: ${spec.title}`, spec.id);
      return ok(() => {
        state.tasks.set(spec.id, { id: spec.id, ...spec.auth ? { auth: spec.auth } : {}, ...spec.words ? { words: spec.words } : {}, title: spec.title, goal: spec.goal, createdBy: actor, reviewer: { ...spec.reviewer },
          worker: { ...spec.worker } as RunSpec, deps: [...deps], owned: [...spec.owned ?? []], derived: [...spec.derived ?? []],
          ...spec.skill ? { skill: spec.skill } : {}, ...spec.repo ? { repo: { ...spec.repo } } : {}, ...spec.capUsd !== undefined ? { capUsd: spec.capUsd } : {},
          state: 'queued', attempts: [] });
      });
    }
    case 'claim': {
      const task = getTask(cmd.task);
      if (actor !== 'orchestrator' && actor !== 'lead' && actor !== 'system') return no('Workers cannot start work.');
      if (!task) return no(`No task ${cmd.task}.`);
      if (task.state !== 'queued' && task.state !== 'sent_back') return no(`Task ${task.id} is ${task.state}; only queued or sent-back work can be claimed.`);
      const dead = deadlockedDeps(state, task);
      if (dead.length) return no(`Task ${task.id} is deadlocked: dependency ${dead.join(', ')} is cancelled; cancel or recreate it.`);
      if (heldNote()) return no(heldNote()!);
      if (!ready(state, task)) return no(`Task ${task.id} waits for ${task.deps.filter(d => state.tasks.get(d)?.state !== 'accepted').join(', ')} to be accepted.`);
      return ok(() => {
        task.attempts.push({ n: task.attempts.length + 1, state: 'running', started: at, progress: at, ...cmd.base ? { base: cmd.base } : {}, ...cmd.clone ? { clone: cmd.clone } : {} });
        task.state = 'claimed'; delete task.evidence; delete task.review;
      });
    }
    case 'pause': case 'resume': {
      const task = getTask(cmd.task), attempt = task?.attempts[cmd.attempt - 1];
      if (actor !== 'system') return no('Only OptChat code pauses or resumes an attempt.');
      if (!task || !attempt || attempt !== current(task)) return no(`No current attempt ${cmd.task}#${cmd.attempt}.`);
      if (cmd.type === 'pause') {
        if (attempt.state !== 'running' && attempt.state !== 'silent') return no(`Attempt ${cmd.task}#${cmd.attempt} is ${attempt.state}; only a live one pauses.`);
        if (cmd.until && !(text(cmd.until) && Number.isFinite(Date.parse(cmd.until)))) return no('A pause-until needs an ISO time.');
        return ok(() => { attempt.state = 'paused'; attempt.pause = { service: cmd.service, note: cmd.note, since: at, ...cmd.until ? { until: cmd.until } : {} }; });
      }
      if (attempt.state !== 'paused') return no(`Attempt ${cmd.task}#${cmd.attempt} is ${attempt.state}, not paused.`);
      return ok(() => { attempt.state = 'running'; attempt.progress = at; delete attempt.pause; });
    }
    case 'bind': case 'progress': case 'silent': case 'attempt_end': case 'fence': {
      const task = getTask(cmd.task), attempt = task?.attempts[cmd.attempt - 1];
      if (actor !== 'system' && !(cmd.type === 'fence' && relay(actor))) return no('Only OptChat code reports attempt progress.');
      if (!task || !attempt) return no(`No attempt ${cmd.task}#${cmd.attempt}.`);
      if (!LIVE_ATTEMPT.has(attempt.state)) return no(`Attempt ${cmd.task}#${cmd.attempt} is ${attempt.state}.`);
      if (cmd.type === 'bind') return attempt.run ? no('Attempt already has its run.') : ok(() => { attempt.run = cmd.run; attempt.progress = at; });
      if (cmd.type === 'progress') return ok(() => { attempt.progress = at; attempt.state = 'running'; });
      if (cmd.type === 'silent') {
        if (attempt.state === 'silent') return no('Already silent.');
        send('orchestrator', 'exception', `Attempt ${task.id}#${attempt.n} has shown no progress since ${attempt.progress}.`, task.id);
        return ok(() => { attempt.state = 'silent'; });
      }
      // The run ended or was fenced before submitting: the task needs a new attempt.
      const unsubmitted = task.state === 'claimed';
      if (unsubmitted) send('orchestrator', 'exception', cmd.type === 'fence' ? `Attempt ${task.id}#${attempt.n} fenced: ${cmd.reason}` : `Attempt ${task.id}#${attempt.n} ${cmd.outcome} without submitting: ${cmd.note}`, task.id);
      return ok(() => {
        attempt.state = cmd.type === 'fence' ? 'fenced' : cmd.outcome;
        if (unsubmitted) task.state = 'sent_back';
      });
    }
    case 'submit': {
      const task = getTask(cmd.task), attempt = task?.attempts[cmd.attempt - 1];
      if (!task || !attempt) return no(`No attempt ${cmd.task}#${cmd.attempt}.`);
      if (actor !== workerActor(task.id, attempt.n)) return no('Only the worker of this attempt submits it.');
      if (attempt !== current(task) || !LIVE_ATTEMPT.has(attempt.state)) return no(`Attempt ${task.id}#${attempt.n} is ${attempt === current(task) ? attempt.state : 'superseded'}; its result is refused (kept for recovery).`);
      if (task.state !== 'claimed') return no(`Task ${task.id} is ${task.state}.`);
      const refusal = evidenceRefusal(cmd.evidence);
      if (refusal) return no(refusal);
      if (cmd.evidence.kind === 'commit' && attempt.base && cmd.evidence.base !== attempt.base) return no(`The commit's base ${cmd.evidence.base} is not the assigned base ${attempt.base}.`);
      send(`reviewer:${task.id}`, 'review', `Review ${task.id}#${attempt.n} (${task.title}).\nGoal: ${task.goal}\nEvidence: ${JSON.stringify(cmd.evidence)}${cmd.note ? `\nWorker note: ${cmd.note}` : ''}`, task.id);
      return ok(() => { task.state = 'submitted'; task.evidence = cmd.evidence; attempt.state = 'finished'; attempt.progress = at; });
    }
    case 'review': {
      const task = getTask(cmd.task), attempt = task && current(task);
      if (!task || !attempt) return no(`No task ${cmd.task}.`);
      if (actor !== reviewerActor(task.id, attempt.n)) return no('Only the reviewer assigned to this submission reviews it.');
      if (task.state !== 'submitted') return no(`Task ${task.id} is ${task.state}, not submitted.`);
      if (!text(cmd.reason, 8000)) return no('A review needs its reason.');
      send('orchestrator', cmd.verdict === 'pass' ? 'reviewed' : 'sent_back', `${task.id}#${attempt.n} review: ${cmd.verdict}. ${cmd.reason}`, task.id);
      return ok(() => { task.review = { verdict: cmd.verdict, reason: cmd.reason, by: actor, at }; task.state = cmd.verdict === 'pass' ? 'reviewed' : 'sent_back'; });
    }
    case 'accept': case 'send_back': {
      const task = getTask(cmd.task);
      if (!relay(actor)) return no('Only the orchestrator or the lead accepts or sends back; workers cannot approve.');
      if (!task) return no(`No task ${cmd.task}.`);
      if (task.state !== 'reviewed' || task.review?.verdict !== 'pass') return no(`Task ${task.id} is ${task.state}; only reviewed work is accepted or sent back.`);
      if (cmd.type === 'send_back') return text(cmd.reason) ? ok(() => { task.state = 'sent_back'; }) : no('Sending back needs a reason.');
      for (const t of state.tasks.values()) if (t.deps.includes(task.id) && t.state === 'queued' && t.deps.every(d => d === task.id || state.tasks.get(d)?.state === 'accepted'))
        send('orchestrator', 'ready', `${t.id} is ready: its dependencies are accepted.`, t.id);
      return ok(() => { task.state = 'accepted'; });
    }
    case 'block': {
      const task = getTask(cmd.task);
      if (actor !== 'system' && !relay(actor)) return no('Workers cannot block tasks.');
      if (!task) return no(`No task ${cmd.task}.`);
      if (isTerminal(task) || task.state === 'blocked') return no(`Task ${task.id} is ${task.state}.`);
      if (!BLOCK_REASONS.includes(cmd.reason) || !text(cmd.note)) return no(`Blocking needs a reason (${BLOCK_REASONS.join(', ')}) and a note.`);
      if (cmd.reason === 'owner') send('owner', 'todo', `${task.id}: ${cmd.note}`, task.id);
      else send('orchestrator', 'exception', `${task.id} blocked (${cmd.reason}): ${cmd.note}`, task.id);
      return ok(() => { const live = current(task); const from = task.state === 'claimed' && live && LIVE_ATTEMPT.has(live.state) ? 'sent_back' : task.state;
        fenceLive(task); task.blocked = { reason: cmd.reason, note: cmd.note, from }; task.state = 'blocked'; });
    }
    case 'unblock': {
      const task = getTask(cmd.task);
      if (actor !== 'system' && !relay(actor)) return no('Workers cannot unblock tasks.');
      if (!task || task.state !== 'blocked' || !task.blocked) return no(`Task ${cmd.task} is not blocked.`);
      const to = task.blocked.from === 'claimed' ? 'sent_back' : task.blocked.from;
      return ok(() => { task.state = to; delete task.blocked; });
    }
    case 'cancel': {
      const task = getTask(cmd.task);
      if (!relay(actor)) return no('Only the orchestrator or the lead cancels work.');
      if (!task) return no(`No task ${cmd.task}.`);
      if (isTerminal(task)) return no(`Task ${task.id} is already ${task.state}.`);
      if (!text(cmd.reason)) return no('Cancelling needs a reason.');
      // Anything waiting on this task can no longer start: say so now, rather than letting it sit queued forever.
      const downstream = dependents(state, task.id);
      if (downstream.length) {
        const ids = downstream.map(t => t.id).join(', ');
        const body = `${task.id} was cancelled, so these downstream tasks are deadlocked and can never start: ${ids}. Cancel or recreate them.`;
        send('orchestrator', 'exception', body, task.id);
        send('lead', 'escalation', body, task.id);
      }
      return ok(() => { fenceLive(task); task.state = 'cancelled'; });
    }
    case 'ask': {
      const task = getTask(cmd.task), attempt = task?.attempts[cmd.attempt - 1], target = getTask(cmd.to), live = target && current(target);
      if (!task || !attempt || actor !== workerActor(task.id, attempt.n) || attempt !== current(task) || !LIVE_ATTEMPT.has(attempt.state)) return no('Only a live worker asks, as itself.');
      if (!ID.test(cmd.id) || state.questions.has(cmd.id)) return no('Question ID invalid or taken.');
      if (!target || target.id === task.id || !live || !LIVE_ATTEMPT.has(live.state) || target.state !== 'claimed') return no(`${cmd.to} has no live worker to ask; ask the orchestrator instead (tell_parent).`);
      if (!text(cmd.text, 2000)) return no('A question is one scoped message under 2000 characters.');
      if (!(Date.parse(cmd.deadline) > Date.parse(at))) return no('A question needs a deadline in the future.');
      const open = [...state.questions.values()].filter(q => !q.answered && !q.expired);
      if (open.some(q => q.from === actor)) return no('One open question at a time.');
      // No cycle: the target must not be waiting, directly or through others, on the asker.
      const waits = (from: string, seen = new Set<string>()): boolean => open.some(q => q.from.startsWith(`worker:${from}#`)
        && (q.to.startsWith(`worker:${task.id}#`) || (!seen.has(q.task) && (seen.add(q.task), waits(q.task, seen)))));
      if (waits(target.id)) return no(`${target.id} is already waiting on ${task.id}; ask the orchestrator instead.`);
      const to = workerActor(target.id, live.n);
      send(to as Recipient, 'question', `Question ${cmd.id} from ${task.id} (answer by ${cmd.deadline}): ${cmd.text}`, target.id);
      return ok(() => { state.questions.set(cmd.id, { id: cmd.id, from: actor, to, task: target.id, text: cmd.text, deadline: cmd.deadline }); });
    }
    case 'answer': {
      const q = state.questions.get(cmd.question);
      if (!q || q.answered || q.expired) return no(`No open question ${cmd.question}.`);
      if (actor !== q.to) return no('Only the asked worker answers.');
      if (!text(cmd.text, 8000)) return no('An answer needs text.');
      send(q.from as Recipient, 'answer', `Answer to ${q.id}: ${cmd.text}`, q.task);
      return ok(() => { q.answered = true; });
    }
    case 'expire': {
      const q = state.questions.get(cmd.question);
      if (actor !== 'system') return no('Only OptChat code expires questions.');
      if (!q || q.answered || q.expired) return no(`No open question ${cmd.question}.`);
      if (Date.parse(q.deadline) > Date.parse(at)) return no('Its deadline has not passed.');
      send('orchestrator', 'exception', `Question ${q.id} from ${q.from} to ${q.to} missed its deadline: ${q.text}`, q.task);
      return ok(() => { q.expired = true; });
    }
    case 'ack': case 'reroute': {
      const d = state.deliveries.get(cmd.delivery);
      if (actor !== 'system') return no('Only OptChat code acknowledges deliveries.');
      if (!d) return no(`No delivery ${cmd.delivery}.`);
      if (state.acked.has(d.id)) return no(`Delivery ${d.id} was already received.`);
      if (d.to === 'owner') return no('Owner to-dos are resolved, not acknowledged.');
      if (cmd.type === 'reroute') send('orchestrator', 'exception', `Could not deliver ${d.id} (${d.kind}) to ${d.to}: ${cmd.reason}\n${d.text}`, d.task);
      return ok(() => { state.acked.add(d.id); });
    }
    case 'todo': case 'escalate': {
      if (cmd.type === 'todo' ? !relay(actor) && actor !== 'system' : actor !== 'orchestrator') return no(cmd.type === 'todo' ? 'Workers cannot add owner to-dos.' : 'Only the orchestrator escalates to the lead.');
      if (!text(cmd.text, 4000)) return no('Needs text.');
      if (cmd.task && !state.tasks.has(cmd.task)) return no(`No task ${cmd.task}.`);
      send(cmd.type === 'todo' ? 'owner' : 'lead', cmd.type === 'todo' ? 'todo' : 'escalation', cmd.text, cmd.task);
      return ok();
    }
    case 'resolve': {
      if (actor !== 'lead') return no('Only the lead resolves an owner to-do.');
      if (!state.todos.has(cmd.todo)) return no(`No open to-do ${cmd.todo}.`);
      if (!text(cmd.note)) return no('Resolving needs a note of what the owner said or did.');
      return ok(() => { state.todos.delete(cmd.todo); });
    }
    case 'message': {
      // A worker's or reviewer's mid-run message reaches the orchestrator only.
      const task = getTask(cmd.task), attempt = task?.attempts[cmd.attempt - 1];
      if (!task || !attempt || (actor !== workerActor(task.id, attempt.n) && actor !== reviewerActor(task.id, attempt.n))) return no('Only the run serving this attempt sends its messages.');
      if (!text(cmd.text, 8000)) return no('A message needs text.');
      send('orchestrator', 'question', `${actor}: ${cmd.text}`, task.id);
      return ok();
    }
    case 'guide': {
      const task = getTask(cmd.task), attempt = task && current(task);
      if (!relay(actor)) return no('Only the orchestrator or the lead guides a worker.');
      if (!task || !attempt || !LIVE_ATTEMPT.has(attempt.state)) return no(`Task ${cmd.task} has no live worker.`);
      if (!text(cmd.text, 8000)) return no('Guidance needs text.');
      send(workerActor(task.id, attempt.n) as Recipient, 'answer', `From the ${actor}: ${cmd.text}`, task.id);
      return ok();
    }
    case 'notice': {
      if (actor !== 'system') return no('Only OptChat code posts notices.');
      if (!text(cmd.text, 8000)) return no('A notice needs text.');
      send('orchestrator', 'exception', cmd.text, cmd.task);
      return ok();
    }
    case 'landed': {
      const task = getTask(cmd.task);
      if (actor !== 'system' && !relay(actor)) return no('Workers cannot land work.');
      if (!task || task.state !== 'accepted') return no(`Task ${cmd.task} is not accepted.`);
      if (task.landed) return no(`Task ${task.id} already landed at ${task.landed}.`);
      if (!/^[0-9a-f]{40}$/.test(cmd.sha)) return no('Landing needs the full sha.');
      if (actor !== 'system' && !text(cmd.reason, 4000)) return no('Marking a task landed by hand needs a recorded reason.');
      return ok(() => { task.landed = cmd.sha; if (cmd.reason) task.landedReason = cmd.reason; });
    }
  }
  return no(`Unknown command ${(cmd as { type: string }).type}.`);
}
