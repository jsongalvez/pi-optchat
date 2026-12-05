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
import { readSettings, roleChoice } from './settings.ts';
import { appendReceipt, assertListed, freeOpencodeId, OPENCODE_PREFIX, parseTokens, readReceipts, startOpencode, type Live } from './opencode.ts';
import { buildEvidence } from './evidence.ts';
import { COVERAGE, gatedRuntime, providerOf, Spend, type Block } from './spend.ts';
import { Watchdog } from './watchdog.ts';
import type { UsageEntry } from '../usage.ts';
import { briefPhases, holds, ownerGate, type OwnerMessage, type Scope } from '../owner-hold.ts';
import { normal } from '../pathfinder.ts';

export interface SwarmDeps {
  profileDirectory: string;
  children: () => Children;
  /** The main agent's inbox (deliverReport with once): durable on its side, so a repeat is dropped there. */
  lead: (text: string) => Promise<void>;
  /** Whether the owner wrote these words in a message (the profile's memory). */
  userSaid: (words: string) => boolean;
  /** The owner's own messages in order, for his holds (owner-hold.ts). Without it no hold is sensed. */
  owner?: () => readonly OwnerMessage[];
  compress: Compressor;
  /** Where the relay works, and where workers without a repository start. */
  cwd: () => string;
  /** The relay's model, as a spawn task names it. */
  relayModel: () => { model?: string; thinking?: RunTask['thinking'] };
  /** The provider of the profile's subagent model: what a run with no model set uses, for its quota service (spend.ts). */
  subagentProvider?: () => string | undefined;
  warn: (text: string) => void;
  now?: () => Date;
  /** The profile's usage ledger: what board runs spent, by run (spend.ts). Without it nothing is metered. */
  usage?: () => readonly UsageEntry[];
  /** A fresh model runtime for one board run; every request it makes passes the spend and quota limit first. */
  runtime?: () => Promise<object>;
  /** Prepares a writer's clone (workspace.ts); without it, repository tasks are refused. */
  workspace?: { prepare(task: Task, attempt: number): { clone: string; base: string }; integrate(task: Task): Promise<string> };
}

export const POLICY = 'swarm-v1';
/** The usage run ID the relay's memory summaries are recorded under, and the bucket the relay's spend counts in. */
export const RELAY_MEMORY = 'swarm-relay-memory', RELAY_TASK = '(orchestrator)';
const HANDLED = '[relay handled]';
export class Swarm {
  private boardValue: Board | undefined;
  private relayMemory: Memory | undefined;
  private relayRun: string | undefined;
  private readonly serial = new Serial();
  private closed = false;
  readonly policy = POLICY;
  private spend: Spend | undefined;
  private dog: Watchdog | undefined;
  private readonly deps: SwarmDeps;
  constructor(deps: SwarmDeps) {
    // Callbacks reach Pi's UI, whose context goes stale on reload: they must never throw out of a late callback (that killed Pi).
    const safe = <A extends unknown[]>(fn: (...a: A) => void) => (...a: A) => { try { fn(...a); } catch (e) { try { console.error(String(e)); } catch { /* nothing left */ } } };
    this.deps = { ...deps, warn: safe(deps.warn), lead: deps.lead }; // a failing lead rejects into pump's catch, which warns safely
    if (deps.usage) this.spend = new Spend(() => this.open(), deps.usage, () => this.settings(), run => this.runTask(run), undefined, () => readReceipts(this.dir));
  }
  /** Live headless opencode workers by their run name ('oc-<task>#<n>'): not Pi runs, so the watchdog asks here. */
  readonly opencodeLive = new Map<string, Live>();
  settings() { return readSettings(this.dir); }
  /** The task a run's spend counts toward; the relay's runs and its summaries count toward the swarm as '(orchestrator)'. */
  private runTask(run: string) {
    if (run === RELAY_MEMORY) return RELAY_TASK;
    const b = this.deps.children().history.records.get(run)?.board;
    return b ? b.task ?? RELAY_TASK : undefined;
  }
  /** Why a new run may not start now (disk, its own model's quota, caps); undefined when it may. 'model' is the run's provider/id
   * when the caller already chose it; else a worker's or reviewer's model is the task's, else the settings' worker/reviewer, else Sonnet
   * (roleChoice); the relay's is its own. The profile's subagent model is used only if a role's model cannot be determined. */
  admit(task: Task | undefined, role: BoardBinding['role'], model?: string): Block | undefined {
    if (role !== 'orchestrator') model = roleChoice(this.dir, role, { model }, task?.[role]).model;
    else model ??= this.deps.relayModel().model;
    return this.spend?.check(task, { starting: true, provider: model ? providerOf(model) : this.deps.subagentProvider?.(), free: role === 'worker' && !!freeOpencodeId(model, this.settings()) });
  }
  get relayBusy() { return this.relayRun !== undefined; }
  watchdog() {
    this.dog ??= new Watchdog({ swarm: this, children: this.deps.children, settings: () => this.settings(), limit: task => task ? this.admit(task, 'worker') : this.admit(undefined, 'orchestrator'), warn: this.deps.warn });
    return this.dog;
  }
  /** After a restart: a relay run Pi resumed is the relay (no second one), then the board delivers what it still owes. */
  recover() {
    const live = this.deps.children().working.find(r => r.board?.role === 'orchestrator');
    if (live) this.relayRun = live.id;
    this.open(); this.kick();
  }
  get dir() { return boardDirectory(this.deps.profileDirectory); }
  /** The board, opened on first use (a profile without a swarm creates nothing until then). */
  open() {
    if (this.closed) throw new Error('The swarm is closed.');
    if (!this.boardValue) { this.boardValue = new Board(this.dir, { now: this.deps.now, warn: this.deps.warn }); this.watchdog().start(); }
    return this.boardValue;
  }
  get opened() { return this.boardValue; }
  userSaid(words: string) { return this.deps.userSaid(words); }
  /** The owner's latest message holding these words: an authorization's owner-message reference. */
  private ownerMessage(words: string) { return this.deps.owner?.().findLast(m => normal(m.text).includes(normal(words))); }
  /** Why the owner's words can't authorize work: they hold work instead of approving it ("let me give it a task"). */
  holdingWords(words: string) {
    const said = this.ownerMessage(words), held = said ? [...holds(said.text)] : [];
    return held.length ? `those words hold work (${held.join(', ')}); they do not approve any. Quote the owner's go, or ask him.` : undefined;
  }
  /** Why board work in these phases may not start under this authorization: an owner hold after its words (owner-hold.ts). */
  ownerRefusal(phases: Iterable<Scope>, auth?: string) {
    const messages = this.deps.owner?.() ?? [], words = auth ? this.open().state.auths.get(auth)?.words : undefined;
    return messages.length ? ownerGate(messages, phases, words ? this.ownerMessage(words) : undefined).refusal : undefined;
  }
  status(o: { full?: boolean }) { return statusText(this.view(), o); }
  view() {
    const v = projection(this.open().state, this.open().date());
    if (!this.spend) return v;
    const byTask = this.spend.byTask(), total = this.spend.total();
    for (const row of v.tasks) { const c = byTask.get(row.id); if (c) row.cost = c; }
    return { ...v, spend: { ...total, capUsd: this.settings().capUsd, coverage: COVERAGE }, quota: this.spend.quotaText() };
  }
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
    if (this.relayRun || this.admit(undefined, 'orchestrator')) return; // Blocked: the watchdog shows it and wakes it once the limit clears.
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
    // A hold the owner gave after this task was queued stops it here, before anything is claimed or spent.
    const held = this.ownerRefusal([...briefPhases(`${task.goal}\n${brief}`), ...task.repo ? ['build' as const] : []], task.auth);
    if (held) throw new BoardRefusal(held);
    // The task's pinned worker (set by the lead) wins over the orchestrator's start choice.
    const chosen = roleChoice(this.dir, 'worker', task.worker, run);
    if (chosen.model.startsWith(OPENCODE_PREFIX)) return this.startOpencode(task, brief, chosen);
    const blocked = this.admit(task, 'worker', chosen.model);
    if (blocked) { board.do('system', { type: 'block', task: id, reason: blocked.reason, note: blocked.note }); return `Not started: ${blocked.note}`; }
    if (task.repo && !this.deps.workspace) throw new BoardRefusal('Repository tasks need worker clones, which this Pi has not set up.');
    const n = task.attempts.length + 1;
    const space = task.repo ? this.deps.workspace!.prepare(task, n) : undefined;
    board.do('orchestrator', { type: 'claim', task: id, ...space ?? {} });
    const { model, thinking } = chosen as { model: string; thinking?: RunTask['thinking'] };
    try {
      const runId = await this.deps.children().spawnBound({ task: workerBrief(board.state.tasks.get(id)!, brief), title: `${id}#${n}`, cwd: space?.clone ?? this.deps.cwd(),
        memory: 'none', model, ...thinking ? { thinking } : {} }, space?.clone ?? this.deps.cwd(), { role: 'worker', task: id, attempt: n });
      board.do('system', { type: 'bind', task: id, attempt: n, run: runId });
      return `Started ${id}#${n} as run ${runId}.`;
    } catch (error) {
      board.do('system', { type: 'attempt_end', task: id, attempt: n, outcome: 'failed', note: `could not start: ${String(error)}` });
      throw error;
    }
  }
  /** A free opencode worker: the same claim, clone, limits and submission as a Pi worker, but a headless process; it fails closed
   * (nothing claimed) unless the exact free model is listed by opencode. */
  private async startOpencode(task: Task, brief: string, chosen: { model: string; thinking?: string }) {
    const board = this.open(), settings = this.settings(), id = freeOpencodeId(chosen.model, settings);
    if (!id) throw new BoardRefusal(`${chosen.model} is not a free opencode model (id ending -free, or in settings freeModels); only free ones run, never a paid substitute.`);
    if (!task.repo || !this.deps.workspace) throw new BoardRefusal('An opencode worker needs a repository task and worker clones.');
    try { assertListed(id); } catch (e) { throw new BoardRefusal(`${String(e instanceof Error ? e.message : e)}; not started.`); }
    if (this.opencodeLive.size >= settings.opencodeConcurrency) return `Not started: ${this.opencodeLive.size} opencode workers already run (setting opencodeConcurrency ${settings.opencodeConcurrency}).`;
    const blocked = this.admit(task, 'worker', chosen.model);
    if (blocked) { board.do('system', { type: 'block', task: task.id, reason: blocked.reason, note: blocked.note }); return `Not started: ${blocked.note}`; }
    const n = task.attempts.length + 1, space = this.deps.workspace.prepare(task, n);
    board.do('orchestrator', { type: 'claim', task: task.id, ...space });
    const name = `oc-${task.id}#${n}`;
    try {
      const { live, done } = startOpencode(id, chosen.thinking ?? 'max', workerBrief(board.state.tasks.get(task.id)!, brief, true), space.clone);
      this.opencodeLive.set(name, live);
      board.do('system', { type: 'bind', task: task.id, attempt: n, run: name });
      this.watchOpencode(done, task.id, n, name, `${OPENCODE_PREFIX}${id}`);
      return `Started ${task.id}#${n} as ${name} (free tier).`;
    } catch (error) {
      board.do('system', { type: 'attempt_end', task: task.id, attempt: n, outcome: 'failed', note: `could not start: ${String(error)}` });
      throw error;
    }
  }
  /** A disposed swarm ignores a late end: the next session recovers the attempt from board.jsonl, as for a gone process. */
  private watchOpencode(done: Promise<{ code: number | null; out: string }>, taskId: string, n: number, name: string, model: string) {
    void done.then(r => { if (!this.closed) this.opencodeEnded(taskId, n, name, model, r); }).catch(e => { if (!this.closed) this.deps.warn(`opencode end: ${String(e)}`); });
  }
  private opencodeEnded(taskId: string, n: number, name: string, model: string, r: { code: number | null; out: string }) {
    this.opencodeLive.delete(name);
    const board = this.open(), task = board.state.tasks.get(taskId), attempt = task?.attempts[n - 1];
    appendReceipt(this.dir, { task: taskId, attempt: n, model, tier: 'free', usd: 0, tokens: parseTokens(r.out), exit: r.code, at: board.date().toISOString() });
    if (!task || !attempt || (attempt.state !== 'running' && attempt.state !== 'silent')) return; // fenced or cancelled meanwhile: nothing it did counts
    try {
      if (r.code !== 0) throw new BoardRefusal(`opencode exited ${r.code}: ${r.out.slice(-600)}`);
      board.do(workerActor(taskId, n), { type: 'submit', task: taskId, attempt: n, evidence: buildEvidence(task, { kind: 'commit', repo: attempt.clone }, attempt.base, attempt.clone!) });
    } catch (error) {
      board.do('system', { type: 'attempt_end', task: taskId, attempt: n, outcome: 'failed', note: `opencode worker ended without a submission: ${String(error instanceof Error ? error.message : error)}`.slice(0, 1500) });
    }
    this.kick();
  }
  private async startReviewer(d: Delivery) {
    const board = this.open(), task = d.task ? board.state.tasks.get(d.task) : undefined, attempt = task && current(task);
    if (!task || !attempt || task.state !== 'submitted') return; // Superseded meanwhile: the item is simply received.
    const blocked = this.admit(task, 'reviewer');
    if (blocked) throw new Error(`reviewer held: ${blocked.note}`);
    const e = task.evidence, cwd = e?.kind === 'commit' ? e.repo : attempt.clone ?? this.deps.cwd();
    const { model, thinking } = roleChoice(this.dir, 'reviewer', task.reviewer);
    await this.deps.children().spawnBound({ task: reviewerBrief(task, d.text), title: `review ${task.id}#${attempt.n}`, cwd, memory: 'none', context: task.reviewer.context ?? 'none',
      model, ...thinking ? { thinking: thinking as RunTask['thinking'] } : {} }, cwd, { role: 'reviewer', task: task.id, attempt: attempt.n, delivery: d.id });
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
    /** Every request of a board run asks the limit first; a refusal blocks its task (or tells the owner, for the relay) and the
     * request never goes out. */
    runtime: async (binding: BoardBinding, _id: string) => {
      if (!this.deps.runtime) throw new Error('No model runtime for board runs.');
      return gatedRuntime(await this.deps.runtime(), model => {
        const board = this.open(), task = binding.task ? board.state.tasks.get(binding.task) : undefined, block = this.spend?.check(task, { provider: model?.provider });
        if (!block) return undefined;
        if (task && task.state !== 'accepted' && task.state !== 'cancelled' && task.state !== 'blocked') board.do('system', { type: 'block', task: task.id, reason: block.reason, note: block.note });
        return block.note;
      });
    },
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
    this.closed = true; this.dog?.stop(); this.opencodeLive.clear();
    await this.serial.run(async () => {});
    await this.relayMemory?.close();
  }
}
