/** The board's tools, one set per role. Each set is bound to its holder's identity in code (the lead, the orchestrator, one worker
 * attempt, one reviewer), so a model can only act as what it was started as. */
import { Type } from 'typebox';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { result } from '../core/tools.ts';
import { BoardRefusal } from './board.ts';
import { resolveDestination } from './destination.ts';
import { buildEvidence, type Claim } from './evidence.ts';
import { current, reviewerActor, workerActor } from './reduce.ts';
import type { Swarm } from './swarm.ts';

const StringEnum = <T extends readonly string[]>(values: T, description: string) => Type.Unsafe<T[number]>({ type: 'string', enum: [...values], description });
const opt = Type.Optional;
const tool = (t: { name: string; label: string; description: string; parameters: unknown; execute: (args: any) => Promise<string> | string }): ToolDefinition => ({
  name: t.name, label: t.label, description: t.description, parameters: t.parameters,
  execute: async (_id: string, args: unknown) => {
    try { return result(await t.execute(args)); }
    catch (error) { if (error instanceof BoardRefusal) return result(`Refused: ${error.message}`); throw error; }
  },
}) as unknown as ToolDefinition;
const list = (s?: string) => (s ?? '').split(',').map(x => x.trim()).filter(Boolean);

const TASK_FIELDS = {
  task: opt(Type.String({ description: 'Task ID (letters, digits, . _ -)' })),
  title: opt(Type.String()), goal: opt(Type.String({ description: 'What done means, checkable by a reviewer.' })),
  deps: opt(Type.String({ description: 'Comma-separated task IDs that must be accepted first.' })),
  owned: opt(Type.String({ description: 'Comma-separated paths the worker may change (dirs cover their contents; * and ** globs).' })),
  derived: opt(Type.String({ description: 'Comma-separated paths regenerated at integration, not owned writes.' })),
  repo: opt(Type.String({ description: 'Git repository a writer works in, cloned per attempt; with branch.' })), branch: opt(Type.String()),
  remote: opt(Type.String({ description: 'Remote that accepted work is pushed to when it lands.' })),
  skill: opt(Type.String({ description: 'Skill the worker opens for the method, when you know it.' })),
  worker_model: opt(Type.String({ description: 'provider/id from models(); unset: profile default.' })), worker_thinking: opt(Type.String()),
  reviewer_model: opt(Type.String()), reviewer_thinking: opt(Type.String()),
  cap_usd: opt(Type.Number({ description: 'Spend cap for this task in normalized public API dollars.' })),
};
/** A repository task's destination (repo + branch + remote) is filled from the repository's tracked upstream, or the task is refused
 * before anything is recorded. */
const repoSpec = (a: Record<string, any>) => a.repo ? { repo: resolveDestination({ path: a.repo, branch: a.branch, remote: a.remote }) } : {};
const taskSpec = (_swarm: Swarm, a: Record<string, any>) => ({ id: a.task, words: a.words, title: a.title, goal: a.goal, deps: list(a.deps), owned: list(a.owned), derived: list(a.derived),
  ...repoSpec(a), ...a.skill ? { skill: a.skill } : {},
  worker: { ...a.worker_model ? { model: a.worker_model } : {}, ...a.worker_thinking ? { thinking: a.worker_thinking } : {} },
  reviewer: { ...a.reviewer_model ? { model: a.reviewer_model } : {}, ...a.reviewer_thinking ? { thinking: a.reviewer_thinking } : {} },
  ...a.cap_usd !== undefined ? { capUsd: a.cap_usd } : {} });

const LEAD_ACTIONS = ['status', 'task', 'accept', 'send_back', 'cancel', 'hold', 'go', 'resolve', 'escalations', 'mark_landed'] as const;
/** The main agent's tool: puts work on the board with the owner's own words as its provenance, and settles what only the lead may. */
export const leadTool = (get: () => Swarm) => tool({ name: 'swarm', label: 'Swarm board',
  description: `The swarm board: work the owner asked for, run by the orchestrator and fresh workers, who report to the board, not to you. status shows owner to-dos first. task adds work; words must be the owner's own message quoted exactly (checked against memory) and stays on the task as provenance; there are no numbered approvals. accept/send_back/cancel settle a task. hold: ONLY when the owner explicitly told you to stop or hold the swarm (words quoted exactly); nothing new starts until go (his explicit go, quoted). resolve closes an owner to-do with what he said. mark_landed records accepted work already verified on its branch as landed, with a reason (no merge, no push); work you rebased by hand with edits (patch differs) is named with sha (or 'rebased as <sha>' in the reason) and recorded only if that commit is on the branch and touches every file the accepted commit touched.`,
  parameters: Type.Object({ action: StringEnum(LEAD_ACTIONS, 'What to do'), words: opt(Type.String({ description: "The owner's exact words (task, hold, go)." })),
    reason: opt(Type.String()), sha: opt(Type.String({ description: 'mark_landed: the landed commit sha (a hand-rebased commit), verified on the branch.' })), todo: opt(Type.String()), ...TASK_FIELDS, full: opt(Type.Boolean()) }),
  execute: (a: Record<string, any>) => {
    const swarm = get(), board = swarm.open();
    const said = () => { if (!a.words || !swarm.userSaid(a.words)) throw new BoardRefusal('words must be the owner\'s own message, quoted exactly as he wrote it; nothing he said matches.'); };
    switch (a.action as typeof LEAD_ACTIONS[number]) {
      case 'status': return swarm.status({ full: a.full });
      case 'escalations': return swarm.status({ full: a.full });
      case 'task': said(); board.do('lead', { type: 'create', task: taskSpec(swarm, a) }); swarm.kick(); return `Task ${a.task} is on the board; the orchestrator takes it from here.`;
      case 'accept': board.do('lead', { type: 'accept', task: a.task }); swarm.kick(); return `${a.task} accepted.`;
      case 'send_back': board.do('lead', { type: 'send_back', task: a.task, reason: a.reason }); return `${a.task} sent back.`;
      case 'cancel': board.do('lead', { type: 'cancel', task: a.task, reason: a.reason }); swarm.kick(); return `${a.task} cancelled.`;
      case 'hold': case 'go': said(); board.do('lead', { type: a.action, words: a.words }); swarm.kick(); return a.action === 'hold' ? 'The swarm is on hold; nothing new starts until his go.' : 'Hold lifted.';
      case 'resolve': board.do('lead', { type: 'resolve', todo: a.todo, note: a.reason }); return `To-do ${a.todo} resolved.`;
      case 'mark_landed': return swarm.markLanded(a.task, a.reason ?? '', 'lead', a.sha ?? a.landed_sha);
    }
    throw new BoardRefusal(`Unknown action ${a.action}.`);
  } });

const RELAY_ACTIONS = ['status', 'start', 'accept', 'send_back', 'cancel', 'guide', 'escalate', 'todo', 'unblock', 'integrate', 'mark_landed'] as const;
/** The orchestrator's tool. It runs the tasks the lead put on the board; only the lead creates tasks. */
export const relayTool = (swarm: Swarm) => tool({ name: 'board', label: 'Swarm board (orchestrator)',
  description: 'Run the swarm board. start: claim a queued or sent-back task and start a fresh worker with your brief (name the skill when you know the method). accept/send_back: settle reviewed work (accept only what meets its goal). cancel; guide: message a live worker; escalate: tell the lead what needs the lead or owner; todo: an owner decision; unblock; integrate: land accepted repository work (work already on the target is recorded landed, no merge or push); mark_landed: record accepted work already verified on its branch as landed, with a reason (no merge, no push); work rebased by hand with edits is named with sha (or \'rebased as <sha>\' in the reason) and recorded only if that commit is on the branch and touches every file the accepted commit touched.',
  parameters: Type.Object({ action: StringEnum(RELAY_ACTIONS, 'What to do'), brief: opt(Type.String({ description: 'start: the worker\'s brief' })), text: opt(Type.String()),
    reason: opt(Type.String()), sha: opt(Type.String({ description: 'mark_landed: the landed commit sha (a hand-rebased commit), verified on the branch.' })), ...TASK_FIELDS }),
  execute: async (a: Record<string, any>) => {
    const board = swarm.open();
    switch (a.action as typeof RELAY_ACTIONS[number]) {
      case 'status': return swarm.status({});
      case 'start': return swarm.startWorker(a.task, a.brief ?? '', { model: a.worker_model, thinking: a.worker_thinking });
      case 'accept': board.do('orchestrator', { type: 'accept', task: a.task }); return `${a.task} accepted.`;
      case 'send_back': board.do('orchestrator', { type: 'send_back', task: a.task, reason: a.reason }); return `${a.task} sent back; start it again with a better brief, or cancel.`;
      case 'cancel': board.do('orchestrator', { type: 'cancel', task: a.task, reason: a.reason }); return `${a.task} cancelled.`;
      case 'guide': board.do('orchestrator', { type: 'guide', task: a.task, text: a.text }); swarm.kick(); return 'Sent.';
      case 'escalate': board.do('orchestrator', { type: 'escalate', text: a.text, task: a.task }); swarm.kick(); return 'Escalated to the lead.';
      case 'todo': board.do('orchestrator', { type: 'todo', text: a.text, task: a.task }); return 'Added to the owner\'s to-dos.';
      case 'unblock': board.do('orchestrator', { type: 'unblock', task: a.task }); return `${a.task} unblocked.`;
      case 'integrate': return swarm.integrate(a.task);
      case 'mark_landed': return swarm.markLanded(a.task, a.reason ?? '', 'orchestrator', a.sha ?? a.landed_sha);
    }
    throw new BoardRefusal(`Unknown action ${a.action}.`);
  } });

/** A worker's tools, bound to one attempt. */
export const workerTools = (swarm: Swarm, task: string, n: number, cwd: string): ToolDefinition[] => [
  tool({ name: 'board_submit', label: 'Submit to the board',
    description: 'Submit your result for review: kind commit (your work committed in your clone; sha defaults to HEAD), file (a report or artifact you wrote; path), or no_change (with the reason nothing needed changing). Empty commits and empty files are refused. Submit once; your reviewer is woken with the evidence only.',
    parameters: Type.Object({ kind: StringEnum(['commit', 'file', 'no_change'] as const, 'Evidence kind'), sha: opt(Type.String()), repo: opt(Type.String()), path: opt(Type.String()), reason: opt(Type.String()), note: opt(Type.String({ description: 'One short note for the reviewer.' })) }),
    execute: (a: Record<string, any>) => {
      const board = swarm.open(), t = board.state.tasks.get(task), attempt = t?.attempts[n - 1];
      if (!t || !attempt) throw new BoardRefusal('Your task is not on the board.');
      const claim: Claim = a.kind === 'commit' ? { kind: 'commit', sha: a.sha, repo: a.repo ?? attempt.clone } : a.kind === 'file' ? { kind: 'file', path: a.path ?? '' } : { kind: 'no_change', reason: a.reason ?? '' };
      board.do(workerActor(task, n), { type: 'submit', task, attempt: n, evidence: buildEvidence(t, claim, attempt.base, cwd), ...a.note ? { note: a.note } : {} });
      swarm.kick(); return 'Submitted. Your reviewer has it; finish your turn with a one-line summary.';
    } }),
  tool({ name: 'board_ask', label: 'Ask another worker',
    description: 'Ask the live worker of another task one scoped question, with a deadline in minutes (default 20). One open question at a time; it cannot assign work, change budgets or approve. If nobody live can answer, use tell_parent (the orchestrator).',
    parameters: Type.Object({ to: Type.String({ description: 'Task ID' }), text: Type.String(), minutes: opt(Type.Number()) }),
    execute: (a: Record<string, any>) => {
      const board = swarm.open(), id = `q${board.state.seq + 1}`;
      board.do(workerActor(task, n), { type: 'ask', id, task, attempt: n, to: a.to, text: a.text, deadline: new Date(board.date().getTime() + (a.minutes ?? 20) * 60_000).toISOString() });
      swarm.kick(); return `Asked (${id}). The answer arrives as a message; keep working meanwhile.`;
    } }),
  tool({ name: 'board_answer', label: 'Answer a question',
    description: 'Answer a question another worker asked you (its ID is in the message).',
    parameters: Type.Object({ question: Type.String(), text: Type.String() }),
    execute: (a: Record<string, any>) => { swarm.open().do(workerActor(task, n), { type: 'answer', question: a.question, text: a.text }); swarm.kick(); return 'Answered.'; } }),
];
/** A reviewer's one tool, bound to the submission it was woken for. */
export const reviewerTools = (swarm: Swarm, task: string, n: number): ToolDefinition[] => [
  tool({ name: 'board_review', label: 'Give the review verdict',
    description: 'Give your verdict on the submission: pass (it meets its goal) or send_back, with the reason (what is missing or wrong, checkable).',
    parameters: Type.Object({ verdict: StringEnum(['pass', 'send_back'] as const, 'Verdict'), reason: Type.String() }),
    execute: (a: Record<string, any>) => {
      const board = swarm.open(), t = board.state.tasks.get(task);
      if (!t || current(t)?.n !== n) throw new BoardRefusal('This submission was superseded.');
      board.do(reviewerActor(task, n), { type: 'review', task, verdict: a.verdict, reason: a.reason }); swarm.kick(); return 'Recorded. Finish your turn.';
    } }),
];
