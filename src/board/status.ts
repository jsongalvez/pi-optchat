/** What the board shows: one projection, built from the state, read by every view (the status tool, Alt+S, the Rex tab through
 * tasks.json, the lead's turn-start to-dos). Problems first. Nothing here changes the board. */
import { current, ready } from './reduce.ts';
import type { BoardState, Task } from './types.ts';

export interface TaskRow {
  id: string; title: string; auth: string; state: Task['state']; attempt?: string; attemptState?: string; run?: string;
  /** Who owes the next step, and what. */
  owes: string; since: string; evidence?: string; blocked?: string; landed?: string; problem?: string;
  /** Filled by the spend ledger (cost.ts) when one is attached. */
  cost?: { usd: number; tokens: number; cacheRead: number; unknown: number };
}
export interface BoardView {
  at: string;
  todos: { id: string; text: string; at: string; task?: string }[];
  problems: string[];
  tasks: TaskRow[];
  inbox: { to: string; count: number }[];
  auths: { id: string; state: string; scope: string; words: string; open: number }[];
  spend?: { usd: number; tokens: number; unknown: number; capUsd?: number; coverage: string };
  /** The shared subscription quota reading, shown beside the swarm and never split across tasks. */
  quota?: string;
}

function owes(state: BoardState, task: Task): string {
  const a = current(task);
  switch (task.state) {
    case 'queued': return ready(state, task) ? 'orchestrator: start it' : `waits for ${task.deps.filter(d => state.tasks.get(d)?.state !== 'accepted').join(', ')}`;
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

export function projection(state: BoardState, now: Date): BoardView {
  const tasks = [...state.tasks.values()].map((task): TaskRow => {
    const a = current(task);
    const problem = task.state === 'blocked' ? `blocked (${task.blocked?.reason}): ${task.blocked?.note}`
      : a?.state === 'silent' ? `no progress since ${a.progress}` : undefined;
    return { id: task.id, title: task.title, auth: task.auth, state: task.state, ...a ? { attempt: `#${a.n}`, attemptState: a.state, ...a.run ? { run: a.run } : {} } : {},
      owes: owes(state, task), since: a?.progress ?? '', ...evidenceText(task) ? { evidence: evidenceText(task) } : {},
      ...task.blocked ? { blocked: `${task.blocked.reason}: ${task.blocked.note}` } : {}, ...task.landed ? { landed: task.landed } : {}, ...problem ? { problem } : {} };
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
    auths: [...state.auths.values()].map(a => ({ id: a.id, state: a.state, scope: a.scope, words: a.words,
      open: [...state.tasks.values()].filter(t => t.auth === a.id && t.state !== 'accepted' && t.state !== 'cancelled').length })),
  };
}

/** The board as plain text, for the status tool and the lead. */
export function statusText(view: BoardView, { full = false } = {}): string {
  const lines: string[] = [];
  if (view.todos.length) lines.push(`Owner to-dos (${view.todos.length}):`, ...view.todos.map(t => `  [${t.id}] ${t.text}`));
  if (view.problems.length) lines.push(`Problems (${view.problems.length}):`, ...view.problems.map(p => `  ${p}`));
  const shown = full ? view.tasks : view.tasks.filter(t => t.state !== 'accepted' && t.state !== 'cancelled' || t.owes !== 'nobody');
  if (shown.length) lines.push('Tasks:', ...shown.map(t => `  ${t.id} · ${t.state}${t.attempt ? ` ${t.attempt} ${t.attemptState}` : ''} · owes: ${t.owes}${t.evidence ? ` · ${t.evidence}` : ''}${t.cost ? ` · $${t.cost.usd.toFixed(2)}${t.cost.unknown ? ` +${t.cost.unknown} calls unpriced` : ''}` : ''} · ${t.title}`));
  const hidden = view.tasks.length - shown.length;
  if (hidden) lines.push(`  (${hidden} finished)`);
  if (view.inbox.length) lines.push(`Undelivered: ${view.inbox.map(i => `${i.to} ${i.count}`).join(', ')}`);
  if (view.spend) lines.push(`Spend (${view.spend.coverage}): $${view.spend.usd.toFixed(2)}${view.spend.capUsd !== undefined ? ` of $${view.spend.capUsd}` : ''}, ${view.spend.tokens} tokens${view.spend.unknown ? `, ${view.spend.unknown} calls without a price` : ''}`);
  const auths = view.auths.filter(a => full || a.state === 'active' || a.state === 'held');
  if (auths.length) lines.push('Authorizations:', ...auths.map(a => `  ${a.id} · ${a.state} · ${a.open} open · ${a.scope}`));
  return lines.join('\n') || 'The swarm board is empty.';
}
