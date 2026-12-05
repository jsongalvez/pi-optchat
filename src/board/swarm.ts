/** The swarm: owner ↔ lead (main chat) ↔ orchestrator ↔ fresh workers, around one board (board.ts). Code, not models, moves
 * every delivery: the lead gets escalations and finished authorizations, never worker results; the orchestrator (relay) gets
 * exceptions, reviews and questions; a submission wakes its reviewer; questions and guidance reach live workers. The relay is
 * a fresh run per wake that reads its own memory (relay/, summarized and zoomable like the main chat's), so its context resets
 * after each finished task. */
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Children, Task as RunTask } from '../agents.ts';
import { Memory } from '../memory.ts';
import type { Compressor } from '../core/memory.ts';
import { childInput } from '../core/messages.ts';
import { memoryTools } from '../tools.ts';
import { logMessage } from '../transcript.ts';
import type { BoardBinding, RunInfo } from '../run-record.ts';
import { Board, BoardRefusal, boardDirectory } from './board.ts';
import { deliveryTag, drain, Serial } from './inbox.ts';
import { current, workerActor } from './reduce.ts';
import { projection, statusText } from './status.ts';
import { leadTool, relayTool, reviewerTools, workerTools } from './tools.ts';
import type { Delivery, Task } from './types.ts';
import { RELAY_RULES, reviewerBrief, workerBrief } from './prompts.ts';

export interface SwarmDeps {
  profileDirectory: string;
  children: () => Children;
  /** The main agent's inbox (deliverReport with once): durable on its side, so a repeat is dropped there. */
  lead: (text: string) => Promise<void>;
  /** Whether the owner wrote these words in a message (the profile's memory). */
  userSaid: (words: string) => boolean;
  compress: Compressor;
  /** Where the relay works, and where workers without a repository start. */
  cwd: () => string;
  /** The relay's model, as a spawn task names it. */
  relayModel: () => { model?: string; thinking?: RunTask['thinking'] };
  warn: (text: string) => void;
  now?: () => Date;
  /** Before any run starts (worker, reviewer, relay): throws a BoardRefusal, or returns a block for the task (spend.ts). */
  admit?: (task: Task | undefined, role: BoardBinding['role']) => { reason: 'quota' | 'disk' | 'spend_cap' | 'meter_unreadable'; note: string } | undefined;
  /** Prepares a writer's clone (workspace.ts); without it, repository tasks are refused. */
  workspace?: { prepare(task: Task, attempt: number): { clone: string; base: string }; integrate(task: Task): Promise<string> };
}

export const POLICY = 'swarm-v1';
const HANDLED = '[relay handled]';
export class Swarm {
  private boardValue: Board | undefined;
  private relayMemory: Memory | undefined;
  private relayRun: string | undefined;
  private readonly serial = new Serial();
  private closed = false;
  readonly policy = POLICY;
  constructor(private readonly deps: SwarmDeps) {}
  get dir() { return boardDirectory(this.deps.profileDirectory); }
  /** The board, opened on first use (a profile without a swarm creates nothing until then). */
  open() {
    if (this.closed) throw new Error('The swarm is closed.');
    this.boardValue ??= new Board(this.dir, { now: this.deps.now, warn: this.deps.warn });
    return this.boardValue;
  }
  get opened() { return this.boardValue; }
  userSaid(words: string) { return this.deps.userSaid(words); }
  status(o: { full?: boolean }) { return statusText(this.view(), o); }
  view() { return projection(this.open().state, this.open().date()); }
  /** Owner to-dos, for the start of every main-chat turn: they never wait behind worker results. */
  todosText() {
    const board = this.boardValue;
    if (!board?.state.todos.size) return undefined;
    return `Owner to-dos on the swarm board (${board.state.todos.size}); raise them with the owner before anything else, and close each with swarm resolve once he answers:\n${[...board.state.todos].map(([id, t]) => `- [${id}] ${t.text}`).join('\n')}`;
  }
  statusLine() {
    const board = this.boardValue;
    if (!board) return '';
    const v = projection(board.state, board.date()), open = v.tasks.filter(t => t.owes !== 'nobody').length;
    return ` · swarm ${open} open${v.problems.length ? `, ${v.problems.length} problems` : ''}${v.todos.length ? `, ${v.todos.length} to-dos` : ''}`;
  }
  /** Moves every pending delivery; serialized, so callers just call it after any change. */
  kick() { if (!this.closed && this.boardValue) void this.serial.run(() => this.pump()).catch(error => this.deps.warn(`Swarm delivery failed: ${String(error)}`)); }
  private async pump() {
    const board = this.open(), children = this.deps.children();
    await drain(board, to => to === 'lead', { received: () => false, deliver: d => this.deps.lead(`${deliveryTag(d.id)} Swarm board (${d.kind}): ${d.text}`) });
    await drain(board, to => to.startsWith('reviewer:'), {
      received: id => [...children.history.records.values()].some(r => r.board?.delivery === id),
      deliver: d => this.startReviewer(d),
    });
    // Guidance, questions and answers reach a live worker; one that has ended can't get them, so the orchestrator does instead.
    for (const d of board.pending(to => to.startsWith('worker:'))) if (!this.liveRun(d.to)) board.do('system', { type: 'reroute', delivery: d.id, reason: 'that worker is no longer running' });
    await drain(board, to => to.startsWith('worker:'), {
      received: id => [...children.history.records.values()].some(r => r.guidance.some(g => g.text.includes(deliveryTag(id)))),
      deliver: async d => { await children.tell(this.liveRun(d.to)!, `${deliveryTag(d.id)} ${d.text}`); },
    });
    await this.wakeRelay();
  }
  /** The live run of attempt 'worker:<task>#<n>'. */
  private liveRun(to: string) {
    const [task, n] = to.slice('worker:'.length).split('#'), attempt = this.open().state.tasks.get(task)?.attempts[Number(n) - 1];
    const run = attempt?.run && (attempt.state === 'running' || attempt.state === 'silent') ? this.deps.children().live(attempt.run) : undefined;
    return run && ['running', 'waiting', 'paused'].includes(run.info.state) ? run.info.id : undefined;
  }
  private relayStore() {
    this.relayMemory ??= new Memory(join(this.dir, 'relay'), this.deps.compress, this.deps.warn);
    return this.relayMemory;
  }
  /** Items the relay received (kept in its memory) that no finished relay run has handled yet: a relay run that failed leaves them
   * here for the next one, so the board never loses them to a relay failure. */
  private unhandled(memory: Memory) {
    const last = memory.root.findLastIndex(e => e.kind === 'note' && memory.text(e.i).startsWith(HANDLED));
    return memory.root.slice(last + 1).filter(e => e.receipt?.startsWith('d'));
  }
  private async wakeRelay() {
    const board = this.open();
    if (this.relayRun || this.deps.admit?.(undefined, 'orchestrator')) return; // Blocked: the watchdog shows it and wakes it once the limit clears.
    const memory = this.relayStore();
    await drain(board, to => to === 'orchestrator', {
      received: id => memory.root.some(e => e.receipt === id),
      deliver: async d => { memory.append('user', `${deliveryTag(d.id)} (${d.kind}${d.task ? `, ${d.task}` : ''}) ${d.text}`, undefined, d.id); await memory.saved(); },
    });
    const taken = this.unhandled(memory);
    if (!taken.length) return;
    await memory.settle();
    const items = taken.map(e => `- ${memory.text(e.i)}`).join('\n');
    const task = `${RELAY_RULES}\n\nNew on the board:\n${items}\n\nBoard now:\n${this.status({})}`;
    const { model, thinking } = this.deps.relayModel();
    this.relayRun = 'starting';
    try {
      this.relayRun = await this.deps.children().spawnBound({ task: childInput({ view: memory.render(), task }), title: 'swarm orchestrator', cwd: this.deps.cwd(), memory: 'none',
        ...model ? { model } : {}, ...thinking ? { thinking } : {} }, this.deps.cwd(), { role: 'orchestrator', delivery: taken[0].receipt });
    } catch (error) { this.relayRun = undefined; throw error; }
  }
  /** Starts a fresh worker on a queued or sent-back task (the orchestrator's 'start'). */
  async startWorker(id: string, brief: string, run: { model?: string; thinking?: string }) {
    const board = this.open(), task = board.state.tasks.get(id);
    if (!task) throw new BoardRefusal(`No task ${id}.`);
    if (!brief.trim()) throw new BoardRefusal('A worker needs a brief.');
    const blocked = this.deps.admit?.(task, 'worker');
    if (blocked) { board.do('system', { type: 'block', task: id, reason: blocked.reason, note: blocked.note }); return `Not started: ${blocked.note}`; }
    if (task.repo && !this.deps.workspace) throw new BoardRefusal('Repository tasks need worker clones, which this Pi has not set up.');
    const n = task.attempts.length + 1;
    const space = task.repo ? this.deps.workspace!.prepare(task, n) : undefined;
    board.do('orchestrator', { type: 'claim', task: id, ...space ?? {} });
    const model = run.model ?? task.worker.model, thinking = (run.thinking ?? task.worker.thinking) as RunTask['thinking'];
    try {
      const runId = await this.deps.children().spawnBound({ task: workerBrief(board.state.tasks.get(id)!, brief), title: `${id}#${n}`, cwd: space?.clone ?? this.deps.cwd(),
        memory: 'none', ...model ? { model } : {}, ...thinking ? { thinking } : {} }, space?.clone ?? this.deps.cwd(), { role: 'worker', task: id, attempt: n });
      board.do('system', { type: 'bind', task: id, attempt: n, run: runId });
      return `Started ${id}#${n} as run ${runId}.`;
    } catch (error) {
      board.do('system', { type: 'attempt_end', task: id, attempt: n, outcome: 'failed', note: `could not start: ${String(error)}` });
      throw error;
    }
  }
  private async startReviewer(d: Delivery) {
    const board = this.open(), task = d.task ? board.state.tasks.get(d.task) : undefined, attempt = task && current(task);
    if (!task || !attempt || task.state !== 'submitted') return; // Superseded meanwhile: the item is simply received.
    const blocked = this.deps.admit?.(task, 'reviewer');
    if (blocked) throw new Error(`reviewer held: ${blocked.note}`);
    const e = task.evidence, cwd = e?.kind === 'commit' ? e.repo : attempt.clone ?? this.deps.cwd();
    const { model, thinking } = task.reviewer;
    await this.deps.children().spawnBound({ task: reviewerBrief(task, d.text), title: `review ${task.id}#${attempt.n}`, cwd, memory: 'none', context: task.reviewer.context ?? 'none',
      ...model ? { model } : {}, ...thinking ? { thinking: thinking as RunTask['thinking'] } : {} }, cwd, { role: 'reviewer', task: task.id, attempt: attempt.n, delivery: d.id });
  }
  integrate(id: string): Promise<string> | string {
    if (!this.deps.workspace) throw new BoardRefusal('Integration needs worker clones, which this Pi has not set up.');
    const task = this.open().state.tasks.get(id);
    if (!task) throw new BoardRefusal(`No task ${id}.`);
    return this.deps.workspace.integrate(task);
  }
  /** Children's hooks for the runs this swarm started. */
  readonly hooks = {
    tools: (binding: BoardBinding, id: string, cwd: string) => binding.role === 'orchestrator'
      ? [relayTool(this), ...memoryTools(() => this.relayStore())]
      : binding.role === 'worker' ? workerTools(this, binding.task!, binding.attempt!, cwd) : reviewerTools(this, binding.task!, binding.attempt!),
    report: (info: RunInfo, text: string) => this.ended(info, text),
    message: (info: RunInfo, text: string) => {
      const b = info.board!;
      if (b.role === 'orchestrator') throw new Error('The orchestrator escalates with board escalate.');
      this.open().do(b.role === 'worker' ? workerActor(b.task!, b.attempt!) : `reviewer:${b.task}#${b.attempt}`, { type: 'message', task: b.task!, attempt: b.attempt!, text });
      this.kick();
    },
  };
  private async ended(info: RunInfo, text: string) {
    const b = info.board!, board = this.open();
    if (b.role === 'orchestrator') {
      try {
        this.logRelay(this.deps.children().messages(info.id));
        if (info.state === 'completed') { this.relayStore().append('note', `${HANDLED} by run ${info.id}`); await this.relayStore().saved(); }
        else { this.deps.warn(`The orchestrator run ${info.id} ended ${info.state}; its items wait for the next wake. ${text.slice(0, 300)}`); return; }
      } finally { if (this.relayRun === info.id) this.relayRun = undefined; }
    } else {
      const task = board.state.tasks.get(b.task!), attempt = task?.attempts[b.attempt! - 1];
      if (b.role === 'worker' && attempt && (attempt.state === 'running' || attempt.state === 'silent'))
        board.do('system', { type: 'attempt_end', task: task!.id, attempt: attempt.n, outcome: info.state === 'completed' ? 'finished' : 'failed', note: text.slice(0, 1500) });
      if (b.role === 'reviewer' && task?.state === 'submitted' && current(task)?.n === b.attempt)
        board.do('system', { type: 'notice', task: task.id, text: `The reviewer of ${task.id}#${b.attempt} ended without a verdict: ${text.slice(0, 1500)}` });
    }
    this.kick();
  }
  /** The relay's run goes into its own memory, as the main chat's turns go into the profile's: everything but the prompt it was given. */
  private logRelay(messages: AgentMessage[]) {
    const memory = this.relayStore();
    for (const message of messages.slice(1)) logMessage(memory, message);
  }
  async close() {
    this.closed = true;
    await this.serial.run(async () => {});
    await this.relayMemory?.close();
  }
}
