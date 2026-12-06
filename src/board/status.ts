/** What the board shows: one projection, built from the state, read by every view (the status tool, Alt+S, the Rex tab through
 * tasks.json, the lead's turn-start to-dos). Problems first. Nothing here changes the board. */
import { current, deadlockedDeps, ready } from './reduce.ts';
import type { BoardState, Task } from './types.ts';

export interface TaskRow {
  id: string; title: string; words?: string; state: Task['state']; attempt?: string; attemptState?: string; run?: string;
  /** Who owes the next step, and what. */
  owes: string; since: string; evidence?: string; blocked?: string; landed?: string; landedReason?: string; problem?: string;
  /** Filled by the spend ledger (cost.ts) when one is attached. */
  cost?: { usd: number; tokens: number; cacheRead: number; unknown: number };
  /** For the owner's views (view.ts): the worker's model, the goal, how many attempts, when work first started and last moved, the
   * newest thing that happened to it, the latest review or worker note, and the commits it produced. */
  model?: string; goal: string; attempts: number; started?: string; updated?: string; news?: { at: string; text: string };
  /** A headless opencode run's live progress (its newest stdout JSON event), filled by the swarm for its view; absent for Pi runs. */
  activity?: string;
  report?: string; commits: string[];
}
export interface BoardView {
  at: string;
  todos: { id: string; text: string; at: string; task?: string }[];
  problems: string[];
  tasks: TaskRow[];
  inbox: { to: string; count: number }[];
  /** The owner's recorded hold, when one is on. */
  hold?: { words: string; at: string };
  spend?: { usd: number; tokens: number; unknown: number; capUsd?: number; coverage: string };
  /** The shared subscription quota reading, shown beside the swarm and never split across tasks. */
  quota?: string;
}

function owes(state: BoardState, task: Task): string {
  const a = current(task);
  switch (task.state) {
    case 'queued': {
      const dead = deadlockedDeps(state, task);
      return dead.length ? `deadlocked: cancelled dep ${dead.join(', ')}` : ready(state, task) ? 'orchestrator: start it' : `waits for ${task.deps.filter(d => state.tasks.get(d)?.state !== 'accepted').join(', ')}`;
    }
    case 'claimed': return `worker #${a?.n}: submit`;
    case 'submitted': return 'reviewer: review';
    case 'reviewed': return 'orchestrator: accept or send back';
    case 'sent_back': return 'orchestrator: new attempt or cancel';
    case 'blocked': return task.blocked?.reason === 'owner' ? 'owner: decide' : `orchestrator: clear ${task.blocked?.reason}`;
    case 'accepted': return task.repo && !task.landed ? 'orchestrator: integrate' : 'nobody';
    case 'cancelled': return 'nobody';
  }
}
const evidenceText = (task: Task) => {
  const e = task.evidence;
  return !e ? undefined : e.kind === 'commit' ? `commit ${e.sha.slice(0, 10)} (${e.files.length} files)` : e.kind === 'file' ? `file ${e.path}` : `no change: ${e.reason.slice(0, 80)}`;
};

/** A task's newest event in plain words, from its deliveries and attempt starts (the board keeps no other timestamps). */
const PLAIN: Partial<Record<string, string>> = { ready: 'ready to start', review: 'submitted for review', reviewed: 'review passed', sent_back: 'review sent it back',
  question: 'asked a question', answer: 'got an answer', escalation: 'raised to the lead', todo: 'needs you', done: 'all work finished' };
function plainNews(kind: string, text: string) {
  if (kind !== 'exception') return PLAIN[kind] ?? kind;
  return /no progress/.test(text) ? 'went quiet' : /without submitting/.test(text) ? 'stopped without submitting' : /fenced/.test(text) ? 'its run was stopped'
    : /blocked/.test(text) ? 'blocked' : /missed its deadline/.test(text) ? 'a question went unanswered' : 'flagged to the orchestrator';
}
function history(state: BoardState) {
  const byTask = new Map<string, { at: string; text: string; kind: string; body: string }[]>();
  for (const d of state.deliveries.values()) if (d.task) {
    const list = byTask.get(d.task) ?? []; byTask.set(d.task, list);
    list.push({ at: d.at, kind: d.kind, body: d.text, text: plainNews(d.kind, d.text) });
  }
  for (const t of state.tasks.values()) for (const a of t.attempts) {
    const list = byTask.get(t.id) ?? []; byTask.set(t.id, list);
    list.push({ at: a.started, kind: 'start', body: '', text: a.n === 1 ? 'started' : 'started again' });
  }
  for (const list of byTask.values()) list.sort((x, y) => x.at.localeCompare(y.at));
  return byTask;
}

export function projection(state: BoardState, now: Date): BoardView {
  const events = history(state);
  const tasks = [...state.tasks.values()].map((task): TaskRow => {
    const a = current(task), log = events.get(task.id) ?? [], last = log.at(-1);
    // The newest report: a review's verdict and reason, or the worker's note with its submission.
    const told = log.findLast(e => e.kind === 'review' || e.kind === 'reviewed' || e.kind === 'sent_back');
    const report = !told ? undefined : told.kind === 'review' ? (n => n && `worker: ${n}`)(told.body.match(/\nWorker note: ([\s\S]*)$/)?.[1])
      : `${told.text}: ${told.body.replace(/^\S+#\d+ review: (pass|send_back)\. /, '')}`;
    const e = task.evidence, commits = [...e?.kind === 'commit' ? [`${e.sha} (${e.files.length} files in ${e.repo})`] : [], ...task.landed ? [`landed ${task.landed}`] : []];
    const problem = task.state === 'blocked' ? `blocked (${task.blocked?.reason}): ${task.blocked?.note}`
      : a?.state === 'paused' ? a.pause?.until ? `paused: opencode free limit; probes again at ${a.pause.until}` : `paused: ${a.pause?.service} 5h meter near its limit; resumes after the reset` : a?.state === 'silent' ? `no progress since ${a.progress}` : undefined;
    return { id: task.id, title: task.title, ...task.words ? { words: task.words } : {}, state: task.state, ...a ? { attempt: `#${a.n}`, attemptState: a.state, ...a.run ? { run: a.run } : {} } : {},
      owes: owes(state, task), since: a?.progress ?? '', ...evidenceText(task) ? { evidence: evidenceText(task) } : {},
      ...task.blocked ? { blocked: `${task.blocked.reason}: ${task.blocked.note}` } : {}, ...task.landed ? { landed: task.landed } : {}, ...task.landedReason ? { landedReason: task.landedReason } : {}, ...problem ? { problem } : {},
      ...task.worker.model ? { model: task.worker.model } : {}, goal: task.goal, attempts: task.attempts.length, ...task.attempts[0] ? { started: task.attempts[0].started, updated: a!.progress } : {},
      ...last ? { news: { at: last.at, text: last.text } } : {}, ...report ? { report } : {}, commits };
  });
  const rank = (t: TaskRow) => t.problem ? 0 : t.state === 'accepted' || t.state === 'cancelled' ? 2 : 1;
  tasks.sort((x, y) => rank(x) - rank(y));
  const inbox = new Map<string, number>();
  for (const d of state.deliveries.values()) if (d.to !== 'owner' && !state.acked.has(d.id)) inbox.set(d.to, (inbox.get(d.to) ?? 0) + 1);
  const open = [...state.questions.values()].filter(q => !q.answered && !q.expired);
  return {
    at: now.toISOString(),
    todos: [...state.todos].map(([id, t]) => ({ id, ...t })),
    problems: [...tasks.flatMap(t => t.problem ? [`${t.id}: ${t.problem}` ] : []), ...open.filter(q => Date.parse(q.deadline) < now.getTime()).map(q => `question ${q.id} past its deadline`)],
    tasks, inbox: [...inbox].map(([to, count]) => ({ to, count })),
    ...state.hold ? { hold: state.hold } : {},
  };
}

/** The board as plain text, for the status tool and the lead. */
export function statusText(view: BoardView, { full = false } = {}): string {
  const lines: string[] = [];
  if (view.hold) lines.push(`OWNER HOLD since ${view.hold.at}: "${view.hold.words.slice(0, 160)}". Nothing new starts until the lead records his go.`);
  if (view.todos.length) lines.push(`Owner to-dos (${view.todos.length}):`, ...view.todos.map(t => `  [${t.id}] ${t.text}`));
  if (view.problems.length) lines.push(`Problems (${view.problems.length}):`, ...view.problems.map(p => `  ${p}`));
  const shown = full ? view.tasks : view.tasks.filter(t => t.state !== 'accepted' && t.state !== 'cancelled' || t.owes !== 'nobody');
  if (shown.length) lines.push('Tasks:', ...shown.map(t => `  ${t.id} · ${t.state}${t.attempt ? ` ${t.attempt} ${t.attemptState}` : ''} · owes: ${t.owes}${t.evidence ? ` · ${t.evidence}` : ''}${t.cost ? ` · $${t.cost.usd.toFixed(2)}${t.cost.unknown ? ` +${t.cost.unknown} calls unpriced` : ''}` : ''} · ${t.title}`));
  const hidden = view.tasks.length - shown.length;
  if (hidden) lines.push(`  (${hidden} finished)`);
  if (view.inbox.length) lines.push(`Undelivered: ${view.inbox.map(i => `${i.to} ${i.count}`).join(', ')}`);
  if (view.spend) lines.push(`Spend (${view.spend.coverage}): $${view.spend.usd.toFixed(2)}${view.spend.capUsd !== undefined ? ` of $${view.spend.capUsd}` : ''}, ${view.spend.tokens} tokens${view.spend.unknown ? `, ${view.spend.unknown} calls without a price` : ''}`);
  return lines.join('\n') || 'The swarm board is empty.';
}
