/** The swarm: owner ↔ lead (main chat) ↔ orchestrator ↔ fresh workers, around one board (board.ts). Code, not models, moves
 * every delivery: the lead gets escalations, never worker results; the orchestrator (relay) gets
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
import { current, reviewerActor, workerActor } from './reduce.ts';
import { projection, statusText } from './status.ts';
import { leadTool, relayTool, reviewerTools, workerTools } from './tools.ts';
import type { Delivery, Task } from './types.ts';
import { RELAY_RULES, reviewerBrief, workerBrief } from './prompts.ts';
import { readSettings, reviewerChoice, ROLE_DEFAULT, roleChoice } from './settings.ts';
import { appendReceipt, appendRunChunk, appendRunLog, assertListed, freeLimitBackoffMs, freeLimitHit, freeOpencodeId, killOpencodeProcessGroup, opencodeAlive, OPENCODE_PREFIX, parseReviewVerdict, parseTokens, readReceipts, startOpencode, type Live } from './opencode.ts';
import { commitFiles, containedSha, landedShaNamedIn, repoPath } from './destination.ts';
import { buildEvidence, tryGit } from './evidence.ts';
import { COVERAGE, gatedRuntime, providerOf, Spend, type Block } from './spend.ts';
import { Watchdog } from './watchdog.ts';
import type { UsageEntry } from '../usage.ts';
import { logFreed } from './disk.ts';

export interface SwarmDeps {
  profileDirectory: string;
  children: () => Children;
  /** The main agent's inbox (deliverReport with once): durable on its side, so a repeat is dropped there. */
  lead: (text: string) => Promise<void>;
  /** Whether the owner wrote these words in a message (the profile's memory). */
  userSaid: (words: string) => boolean;
  /** No longer used (holds are explicit records now); left so the caller in src/index.ts still compiles. */
  owner?: () => readonly unknown[];
  /** Seconds-scale poll while a run waits out a 5h pause (default 5000 ms). */
  pollMs?: number;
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
    if (deps.usage) this.spend = new Spend(() => this.open(), deps.usage, () => this.settings(), run => this.runTask(run), undefined, () => readReceipts(this.dir),
      { logFreed: lines => { try { logFreed(this.dir, lines); } catch { /* the log is a courtesy; freeing space matters more */ } this.deps.warn(`Low disk: freed ${lines.join('; ')}`); } });
  }
  /** Live headless opencode runs by their run name ('oc-<task>#<n>' workers, 'oc-review-<task>#<n>' reviewers): not Pi runs, so the watchdog asks here for workers. */
  readonly opencodeLive = new Map<string, Live>();
  /** freeOnly pins already logged by this swarm, so a paid pin is said once, never run (settings.ts). */
  private readonly freeOnlyLogged = new Set<string>();
  /** Free runs whose output is already reaching their per-run log as it arrives (logStream); their end must not log it twice. */
  private readonly loggedRuns = new Set<string>();
  /** The free limit's hold (opencode 429): new opencode starts wait until `opencodeHoldUntil` (the server's retryAfterMs capped at a
   * 10-minute probe), then exactly one start probes; its outcome clears the hold or sets a new one. A worker that hit the 429 is
   * paused (not failed) and the watchdog restarts that same attempt when the hold expires. */
  private opencodeHoldUntil = 0;
  private opencodeHoldNote = '';
  private opencodeProbing = false;
  private opencodeBackoffStep = 0;
  /** What a paused headless worker restarts with (its prompt cannot be rebuilt from the board), by run name. */
  private readonly opencodeWorkerBriefs = new Map<string, { id: string; variant: string; prompt: string; cwd: string }>();
  /** Free reviewers held for their one retry after a 429 (their delivery is already acked), by '<task>#<n>'. */
  private readonly heldReviewers = new Map<string, { n: number; id: string; text: string; chosen: { model: string; thinking?: string }; cwd: string }>();
  private nowMs() { return this.deps.now?.().getTime() ?? Date.now(); }
  /** The current free-limit hold, for the watchdog (its expiry wakes ready work and resumes paused attempts). */
  opencodeHold() { return this.opencodeHoldUntil > 0 ? { until: this.opencodeHoldUntil, probing: this.opencodeProbing, note: this.opencodeHoldNote } : undefined; }
  /** Whether a paused headless worker's run can be restarted by this swarm (its brief is still held here). */
  hasOpencodeWorkerBrief(run: string) { return this.opencodeWorkerBriefs.has(run); }
  /** Why a new opencode start may not run now; undefined when it may. Consumes the one probe start when a hold has just expired. */
  private opencodeStartGate(): string | undefined {
    const now = this.nowMs();
    if (this.opencodeHoldUntil > now) return `opencode free limit: new opencode starts are paused until ${new Date(this.opencodeHoldUntil).toISOString()} (${this.opencodeHoldNote})`;
    if (this.opencodeHoldUntil > 0) {
      if (this.opencodeProbing) return 'opencode free limit: one probe start is already running; other opencode starts wait for it.';
      this.opencodeProbing = true;
    }
    return undefined;
  }
  private releaseOpencodeProbe() { this.opencodeProbing = false; }
  /** A 429 ends a run: hold new opencode starts (retryAfterMs honored, probed again after at most 10 minutes) and count it for the backoff. */
  private noteOpencodeFreeLimit(out: string): number {
    const wait = freeLimitBackoffMs(out, this.opencodeBackoffStep);
    this.opencodeBackoffStep++;
    this.opencodeHoldUntil = this.nowMs() + wait;
    this.opencodeHoldNote = `probe again in ${Math.round(wait / 1000)}s`;
    this.opencodeProbing = false;
    return this.opencodeHoldUntil;
  }
  /** A probe start that did not hit the free limit clears the hold; an ordinary run ending clears nothing (a server retry delay is still honored). */
  private noteOpencodeRunOk() {
    if (!this.opencodeProbing) return;
    this.opencodeProbing = false; this.opencodeBackoffStep = 0; this.opencodeHoldUntil = 0; this.opencodeHoldNote = '';
  }
  /** Kills every headless run of a task (worker and reviewer), whole process groups, and forgets their restart briefs. */
  killOpencodeRunsForTask(taskId: string) {
    for (const [name, live] of [...this.opencodeLive]) {
      if (!name.startsWith(`oc-${taskId}#`) && !name.startsWith(`oc-review-${taskId}#`)) continue;
      killOpencodeProcessGroup(live);
      this.opencodeLive.delete(name);
      this.opencodeWorkerBriefs.delete(name);
    }
    for (const key of [...this.heldReviewers.keys()]) if (key.startsWith(`${taskId}#`)) this.heldReviewers.delete(key);
  }
  /** Cancels a task: the board fences its attempt, a headless worker's process group is killed (it would otherwise run on), and a live Pi worker is stopped. */
  cancelTask(taskId: string, reason: string, actor: 'lead' | 'orchestrator'): string {
    const board = this.open();
    board.do(actor, { type: 'cancel', task: taskId, reason });
    const run = board.state.tasks.get(taskId)?.attempts.at(-1)?.run;
    if (run && !run.startsWith('oc-')) { try { void this.deps.children().stop?.(run)?.catch(() => {}); } catch { /* a fake or gone run: the board state already ended the attempt */ } }
    this.killOpencodeRunsForTask(taskId);
    this.kick();
    return `${taskId} cancelled.`;
  }
  settings() { return readSettings(this.dir); }
  /** The task a run's spend counts toward; the relay's runs and its summaries count toward the swarm as '(orchestrator)'. */
  private runTask(run: string) {
    if (run === RELAY_MEMORY) return RELAY_TASK;
    const b = this.deps.children().history.records.get(run)?.board;
    return b ? b.task ?? RELAY_TASK : undefined;
  }
  /** Why a new run may not start now (disk, its own model's quota, caps); undefined when it may. 'model' is the run's provider/id
   * when the caller already chose it; else a worker's model is roleChoice's, a reviewer's is reviewerChoice's (free worker included);
   * the relay's is its own. The profile's subagent model is used only if a role's model cannot be determined. A free opencode
   * worker or reviewer skips the quota stop. */
  admit(task: Task | undefined, role: BoardBinding['role'], model?: string): Block | undefined {
    if (role !== 'orchestrator') model = model ? roleChoice(this.dir, role, { model }, task?.[role]).model
      : role === 'reviewer' ? reviewerChoice(this.dir, task ?? { worker: {}, reviewer: {} }).model
      : roleChoice(this.dir, role, task?.worker).model;
    else model ??= this.deps.relayModel().model;
    return this.spend?.check(task, { starting: true, provider: model ? providerOf(model) : this.deps.subagentProvider?.(), free: (role === 'worker' || role === 'reviewer') && !!freeOpencodeId(model, this.settings()) });
  }
  /** freeOnly, said once: a task/start pin that is not a free opencode model is logged (warn and a board notice) and never run;
   * the run goes on the settings' free model instead. Free pins and no pin say nothing. */
  private logFreeOnlyOverride(task: Task, role: 'worker' | 'reviewer', pinned: string | undefined, effective: string) {
    if (!pinned || pinned === effective || !this.settings().freeOnly || freeOpencodeId(pinned, this.settings())) return;
    const key = `${task.id}:${role}:${pinned}->${effective}`;
    if (this.freeOnlyLogged.has(key)) return;
    this.freeOnlyLogged.add(key);
    const text = `freeOnly: the ${role} pin ${pinned} for ${task.id} is not a free opencode model and was not run; ${task.id} runs on ${effective} instead.`;
    if ([...this.open().state.deliveries.values()].some(d => d.text === text)) return; // already logged by an earlier swarm instance
    this.deps.warn(text);
    try { this.open().do('system', { type: 'notice', task: task.id, text }); } catch (e) { this.deps.warn(`freeOnly notice: ${String(e)}`); }
  }
  get relayBusy() { return this.relayRun !== undefined; }
  watchdog() {
    this.dog ??= new Watchdog({ swarm: this, children: this.deps.children, settings: () => this.settings(), limit: task => task ? this.admit(task, 'worker') : this.admit(undefined, 'orchestrator'), warn: this.deps.warn, now: () => this.nowMs() });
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
  /** Why new board work may not start: the owner's explicit hold, recorded by the lead and lifted only by his go. */
  holdRefusal() {
    const hold = this.open().state.hold;
    return hold ? `The owner's hold is on (${hold.words.slice(0, 120)}); nothing new starts until the lead records his go.` : undefined;
  }
  /** A worker's run asks to go on while its service's 5h meter is near its limit: it pauses (after the step it just finished), and the
   * request waits until the watchdog resumes the attempt after the reset. A reviewer or the relay (no attempt to pause) just waits
   * until the 5h block clears. Resolves to undefined to go on, or a refusal if the attempt ended meanwhile or a hard limit applies. */
  private async waitOutFiveHour(binding: BoardBinding, provider: string | undefined, block: Block): Promise<string | undefined> {
    const board = this.open(), poll = this.deps.pollMs ?? 5000;
    const task = binding.task ? board.state.tasks.get(binding.task) : undefined, own = binding.role === 'worker' && task ? task.attempts[binding.attempt! - 1] : undefined;
    if (own && (own.state === 'running' || own.state === 'silent') && own === current(task!))
      board.do('system', { type: 'pause', task: task!.id, attempt: own.n, service: block.pause!.service, note: block.note });
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, poll).unref());
      if (this.closed) return 'the swarm closed while paused';
      if (own) { // The watchdog resumes it; a fence, cancel or end while paused ends the wait.
        if (own.state === 'running') { // Resumed: re-check, in case a hard limit (weekly/monthly) or the 5h meter bites again.
          const now = this.spend?.check(task, { provider });
          if (now?.pause) { board.do('system', { type: 'pause', task: task!.id, attempt: own.n, service: now.pause.service, note: now.note }); continue; }
          return now?.note;
        }
        if (own.state !== 'paused') return `attempt ended while paused (${own.state})`;
      } else {
        const now = this.spend?.check(task, { provider });
        if (!now?.pause) return now?.note;
      }
    }
  }
  status(o: { full?: boolean }) { return statusText(this.view(), o); }
  view() {
    const v = projection(this.open().state, this.open().date());
    // A headless worker's progress is its process and stdout JSON events, shown here (the watchdog also records them on the board).
    for (const row of v.tasks) {
      const live = row.run ? this.opencodeLive.get(row.run) : undefined;
      if (live && opencodeAlive(live)) row.activity = (live.events ?? 0) > 0 ? `opencode: ${live.lastEvent ?? 'event'} (${live.events} events)` : 'opencode: running';
    }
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
    // A cancel recorded straight on the board (not through cancelTask) still kills: no headless run of a cancelled task survives a pump.
    for (const t of board.state.tasks.values()) if (t.state === 'cancelled') this.killOpencodeRunsForTask(t.id);
    this.retryHeldReviewers();
    await drain(board, to => to === 'lead', { received: () => false, deliver: d => this.deps.lead(`${deliveryTag(d.id)} Swarm board (${d.kind}): ${d.text}`) });
    await drain(board, to => to.startsWith('reviewer:'), {
      received: id => [...children.history.records.values()].some(r => r.board?.delivery === id),
      deliver: d => this.startReviewer(d),
    });
    // Guidance, questions and answers reach a live Pi worker; one that has ended can't get them, so the orchestrator does instead.
    // A headless opencode worker is alive differently — its process and stdout events, never a Pi run — and it has no inbox to guide
    // into: that is recorded as undeliverable-to-headless, never misreported as a worker that stopped running.
    for (const d of board.pending(to => to.startsWith('worker:'))) {
      const attempt = this.attemptOf(d.to), run = attempt?.run;
      if (run?.startsWith('oc-')) {
        const live = this.opencodeLive.get(run);
        const reason = live && opencodeAlive(live)
          ? 'undeliverable to a headless opencode worker: its process is alive, but it has no live guidance inbox'
          : attempt?.state === 'paused'
            ? 'undeliverable to a headless opencode worker: it is paused after a free-limit 429 and has no live guidance inbox'
            : 'that worker is no longer running';
        board.do('system', { type: 'reroute', delivery: d.id, reason });
      } else if (!this.liveRun(d.to)) board.do('system', { type: 'reroute', delivery: d.id, reason: 'that worker is no longer running' });
    }
    await drain(board, to => to.startsWith('worker:'), {
      received: id => [...children.history.records.values()].some(r => r.guidance.some(g => g.text.includes(deliveryTag(id)))),
      deliver: async d => { await children.tell(this.liveRun(d.to)!, `${deliveryTag(d.id)} ${d.text}`); },
    });
    await this.wakeRelay();
  }
  /** The attempt 'worker:<task>#<n>' names, when it still exists. */
  private attemptOf(to: string) {
    const [task, n] = to.slice('worker:'.length).split('#');
    return this.open().state.tasks.get(task)?.attempts[Number(n) - 1];
  }
  /** The live Pi run of attempt 'worker:<task>#<n>' (headless opencode runs are never Pi runs). */
  private liveRun(to: string) {
    const attempt = this.attemptOf(to);
    const run = attempt?.run && (attempt.state === 'running' || attempt.state === 'silent' || attempt.state === 'paused') ? this.deps.children().live(attempt.run) : undefined;
    return run && ['running', 'waiting', 'paused'].includes(run.info.state) ? run.info.id : undefined;
  }
  /** Held free reviewers whose free-limit hold has expired: one probe retry (the first held one), the rest wait for its outcome. */
  private retryHeldReviewers() {
    if (!this.heldReviewers.size || this.nowMs() < this.opencodeHoldUntil) return;
    for (const [key, held] of [...this.heldReviewers]) {
      const board = this.open(), task = board.state.tasks.get(key.slice(0, key.lastIndexOf('#')));
      if (!task || current(task)?.n !== held.n || task.state !== 'submitted') { this.heldReviewers.delete(key); continue; }
      try {
        this.startOpencodeReviewer(task, held.n, { id: held.id, text: held.text }, held.chosen, held.cwd, true);
        this.heldReviewers.delete(key);
      } catch (e) {
        const text = e instanceof Error ? e.message : String(e);
        if (/free limit|probe start/.test(text)) break; // still held elsewhere: the next kick retries
        this.deps.warn(`held free reviewer retry for ${task.id}#${held.n}: ${text}`);
        this.heldReviewers.delete(key);
        this.escalateReviewer(task.id, held.n, `held retry could not start: ${text}`);
      }
      break; // one probe at a time
    }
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
    // An owner hold recorded after this task was queued stops it here, before anything is claimed or spent.
    const held = this.holdRefusal();
    if (held) throw new BoardRefusal(held);
    // The task's pinned worker (set by the lead) wins over the orchestrator's start choice; under freeOnly the settings' free
    // worker wins over both, and a paid pin is logged once here, before any claim.
    const chosen = roleChoice(this.dir, 'worker', task.worker, run);
    this.logFreeOnlyOverride(task, 'worker', task.worker?.model ?? run.model, chosen.model);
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
    if (this.opencodeLive.size >= settings.opencodeConcurrency) return `Not started: ${this.opencodeLive.size} opencode runs already run (setting opencodeConcurrency ${settings.opencodeConcurrency}).`;
    const blocked = this.admit(task, 'worker', chosen.model);
    if (blocked) { board.do('system', { type: 'block', task: task.id, reason: blocked.reason, note: blocked.note }); return `Not started: ${blocked.note}`; }
    const held = this.opencodeStartGate();
    if (held) return `Not started: ${held}`;
    const n = task.attempts.length + 1;
    let space: ReturnType<NonNullable<SwarmDeps['workspace']>['prepare']>;
    try { space = this.deps.workspace.prepare(task, n); board.do('orchestrator', { type: 'claim', task: task.id, ...space }); }
    catch (error) { this.releaseOpencodeProbe(); throw error; }
    const name = `oc-${task.id}#${n}`, variant = chosen.thinking ?? 'max';
    let live: Live | undefined;
    try {
      const prompt = workerBrief(board.state.tasks.get(task.id)!, brief, true);
      const started = startOpencode(id, variant, prompt, space.clone, this.logStream(name));
      live = started.live;
      this.opencodeLive.set(name, live);
      this.opencodeWorkerBriefs.set(name, { id, variant, prompt, cwd: space.clone });
      board.do('system', { type: 'bind', task: task.id, attempt: n, run: name });
      this.watchOpencode(started.done, task.id, n, name, `${OPENCODE_PREFIX}${id}`);
      return `Started ${task.id}#${n} as ${name} (free tier).`;
    } catch (error) {
      this.releaseOpencodeProbe();
      this.opencodeWorkerBriefs.delete(name);
      if (live) { killOpencodeProcessGroup(live); this.opencodeLive.delete(name); }
      board.do('system', { type: 'attempt_end', task: task.id, attempt: n, outcome: 'failed', note: `could not start: ${String(error)}` });
      throw error;
    }
  }
  /** Restarts a free-limit-paused headless worker as the same attempt (same process name, brief and clone), when the hold allows its probe start. */
  resumeOpencodeWorker(taskId: string, n: number): boolean {
    const board = this.open(), task = board.state.tasks.get(taskId), attempt = task?.attempts[n - 1];
    if (!task || !attempt || attempt.state !== 'paused' || !attempt.run?.startsWith('oc-')) return false;
    const info = this.opencodeWorkerBriefs.get(attempt.run);
    if (!info || this.opencodeLive.has(attempt.run)) return false;
    if (this.opencodeLive.size >= this.settings().opencodeConcurrency) return false;
    if (this.opencodeStartGate()) return false;
    try {
      const { live, done } = startOpencode(info.id, info.variant, info.prompt, info.cwd, this.logStream(attempt.run));
      this.opencodeLive.set(attempt.run, live);
      try { board.do('system', { type: 'resume', task: taskId, attempt: n }); }
      catch (e) { this.opencodeLive.delete(attempt.run); killOpencodeProcessGroup(live); this.releaseOpencodeProbe(); throw e; }
      this.watchOpencode(done, taskId, n, attempt.run, `${OPENCODE_PREFIX}${info.id}`);
      return true;
    } catch (e) { this.releaseOpencodeProbe(); this.deps.warn(`opencode resume for ${taskId}#${n}: ${String(e)}`); return false; }
  }
  /** A disposed swarm ignores a late end: the next session recovers the attempt from board.jsonl, as for a gone process. */
  private watchOpencode(done: Promise<{ code: number | null; out: string }>, taskId: string, n: number, name: string, model: string) {
    void done.then(r => { if (!this.closed) this.opencodeEnded(taskId, n, name, model, r); }).catch(e => { if (!this.closed) this.deps.warn(`opencode end: ${String(e)}`); });
  }
  /** A finished headless run's stdout, kept in the shared per-run log (workers and reviewers alike); a logging failure never costs the verdict or submission. */
  private logRun(name: string, out: string) { try { appendRunLog(this.dir, name, out); } catch (e) { this.deps.warn(`run log ${name}: ${String(e)}`); } }
  /** The arriving-output sink for one free run: bounded like the in-memory buffer (8 MB), appended to its per-run log as
   * chunks land so Enter-to-Watch can follow it live; the run is marked logged so its end does not write the buffer again. */
  private logStream(name: string) {
    let bytes = 0;
    return (chunk: string) => {
      if (bytes >= 8_000_000) return;
      const piece = chunk.slice(0, 8_000_000 - bytes); bytes += piece.length;
      try { appendRunChunk(this.dir, name, piece); this.loggedRuns.add(name); } catch (e) { this.deps.warn(`run log ${name}: ${String(e)}`); }
    };
  }
  /** At a free run's end: its output is already in the log as it arrived; only a run that never streamed (it died before
   * its first chunk, say) has its buffered output written whole here, so nothing a run said is lost either way. */
  private finishRunLog(name: string, out: string) {
    if (this.loggedRuns.delete(name)) return;
    this.logRun(name, out);
  }
  private opencodeEnded(taskId: string, n: number, name: string, model: string, r: { code: number | null; out: string }) {
    this.opencodeLive.delete(name);
    this.finishRunLog(name, r.out);
    const board = this.open(), task = board.state.tasks.get(taskId), attempt = task?.attempts[n - 1];
    appendReceipt(this.dir, { task: taskId, attempt: n, model, tier: 'free', usd: 0, tokens: parseTokens(r.out), exit: r.code, at: board.date().toISOString() });
    // A free-limit 429 is not a failure: the attempt pauses (the watchdog restarts it after the backoff, as one probe), and new
    // opencode starts are held meanwhile. The restart brief is kept only for that pause.
    if (freeLimitHit(r.out, r.code)) {
      const until = new Date(this.noteOpencodeFreeLimit(r.out)).toISOString();
      if (!task || !attempt || (attempt.state !== 'running' && attempt.state !== 'silent')) this.opencodeWorkerBriefs.delete(name);
      else {
        try { board.do('system', { type: 'pause', task: taskId, attempt: n, service: 'opencode (free)', note: `opencode free limit (429): attempt paused, not failed; new opencode starts held, this attempt probes again at ${until}.`, until }); }
        catch (e) { this.opencodeWorkerBriefs.delete(name); this.deps.warn(`opencode 429 pause for ${taskId}#${n}: ${String(e)}`); }
      }
      this.kick();
      return;
    }
    this.noteOpencodeRunOk();
    this.opencodeWorkerBriefs.delete(name);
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
    const chosen = reviewerChoice(this.dir, task);
    this.logFreeOnlyOverride(task, 'reviewer', task.reviewer?.model, chosen.model);
    const blocked = this.admit(task, 'reviewer', chosen.model);
    if (blocked) throw new Error(`reviewer held: ${blocked.note}`);
    const e = task.evidence, cwd = e?.kind === 'commit' ? e.repo : attempt.clone ?? this.deps.cwd();
    if (chosen.model.startsWith(OPENCODE_PREFIX)) { this.startOpencodeReviewer(task, attempt.n, d, chosen, cwd, false); return; }
    await this.startPiReviewer(task, attempt.n, d, cwd, chosen);
  }
  /** A Pi reviewer: the original route, used when the reviewer's model is not an opencode one (and as the free-limit fallback). */
  private async startPiReviewer(task: Task, n: number, d: Pick<Delivery, 'id' | 'text'>, cwd: string, chosen: { model: string; thinking?: string }) {
    const { model, thinking } = chosen;
    await this.deps.children().spawnBound({ task: reviewerBrief(task, d.text), title: `review ${task.id}#${n}`, cwd, memory: 'none', context: task.reviewer.context ?? 'none',
      model, ...thinking ? { thinking: thinking as RunTask['thinking'] } : {} }, cwd, { role: 'reviewer', task: task.id, attempt: n, delivery: d.id });
  }
  /** The Pi model a free-limit fallback reviews on: a paid settings reviewer if one is set, else Sonnet; never an opencode model. */
  private piReviewerChoice(): { model: string; thinking: string } {
    const set = this.settings().reviewer;
    return set && !set.model.startsWith(OPENCODE_PREFIX) ? { ...set } : { ...ROLE_DEFAULT };
  }
  /** A free opencode reviewer, like a free worker (startOpencode): the same exact-free-model and listing checks, the same
   * concurrency cap, read-only by its brief in the submitted clone, with the verdict parsed from its last line when it ends. It
   * never substitutes a paid model: the only Pi fallback is a derived (unpinned, non-freeOnly) reviewer whose free route is
   * unavailable (unlisted, or a free-limit 429). */
  private startOpencodeReviewer(task: Task, n: number, d: Pick<Delivery, 'id' | 'text'>, chosen: { model: string; thinking?: string }, cwd: string, retry: boolean) {
    const settings = this.settings(), id = freeOpencodeId(chosen.model, settings);
    if (!id) throw new Error(`${chosen.model} is not a free opencode model (id ending -free, or in settings freeModels); reviewer not started, never a paid substitute.`);
    try { assertListed(id); } catch (e) {
      if (!task.reviewer?.model && !settings.freeOnly) { // the free route itself is unavailable, and no pin demands it: Pi reviews instead
        void this.startPiReviewer(task, n, d, cwd, this.piReviewerChoice()).catch(err => this.deps.warn(`Pi reviewer fallback for ${task.id}#${n}: ${String(err)}`));
        return;
      }
      throw new Error(`${String(e instanceof Error ? e.message : e)}; reviewer not started.`);
    }
    if (this.opencodeLive.size >= settings.opencodeConcurrency) throw new Error(`reviewer held: ${this.opencodeLive.size} opencode runs already run (setting opencodeConcurrency ${settings.opencodeConcurrency}).`);
    const held = this.opencodeStartGate();
    if (held) throw new Error(`reviewer held: ${held}`);
    const name = `oc-review-${task.id}#${n}`, model = `${OPENCODE_PREFIX}${id}`;
    const prompt = [reviewerBrief(task, d.text, true),
      ...retry ? ['This is a retry: your previous run ended without a parseable verdict line. End with exactly one last line of JSON: {"verdict":"pass","reason":"..."} or {"verdict":"send_back","reason":"..."}.'] : []].join('\n\n');
    let started: ReturnType<typeof startOpencode>;
    try { started = startOpencode(id, chosen.thinking ?? 'max', prompt, cwd, this.logStream(name)); }
    catch (e) { this.releaseOpencodeProbe(); throw e; }
    const { live, done } = started;
    this.opencodeLive.set(name, live);
    void done.then(r => { if (!this.closed) return this.opencodeReviewerEnded(task, n, name, model, chosen, r, retry, d, cwd); }).catch(e => { if (!this.closed) this.deps.warn(`opencode reviewer end: ${String(e)}`); });
  }
  /** A free reviewer ended: its stdout is in the shared per-run log and receipted like a worker's; a parseable last-line verdict is
   * recorded exactly as a Pi reviewer's board_review call would. No parseable verdict: notice 'reviewer ended without a verdict',
   * one retry on the free route, then escalate (a free-limit fallback to Pi only for an unpinned reviewer, above). */
  private async opencodeReviewerEnded(task0: Task, n: number, name: string, model: string, chosen: { model: string; thinking?: string }, r: { code: number | null; out: string }, retry: boolean, d: Pick<Delivery, 'id' | 'text'>, cwd: string) {
    this.opencodeLive.delete(name);
    this.finishRunLog(name, r.out);
    const board = this.open(), task = board.state.tasks.get(task0.id);
    appendReceipt(this.dir, { task: task0.id, attempt: n, model, tier: 'free', usd: 0, tokens: parseTokens(r.out), exit: r.code, at: board.date().toISOString() });
    if (!task || current(task)?.n !== n || task.state !== 'submitted') return; // settled or superseded meanwhile: nothing it said counts
    // A free-limit 429 on the first run holds the one retry until the backoff expires (then it is the probe), instead of spending
    // the retry at once into the same limit; a 429 on the retry itself falls through to the Pi fallback / escalation below.
    const limited = freeLimitHit(r.out, r.code);
    if (!retry && limited) {
      const until = new Date(this.noteOpencodeFreeLimit(r.out)).toISOString(), detail = `free run ${name} exited ${r.code}: ${r.out.trim().slice(-600)}`;
      board.do('system', { type: 'notice', task: task.id, text: `The reviewer of ${task.id}#${n} hit the opencode free limit (${detail}); its retry is held until ${until}, then probes once.`.slice(0, 1500) });
      this.heldReviewers.set(`${task.id}#${n}`, { n, id: d.id, text: d.text, chosen, cwd });
      this.kick();
      return;
    }
    if (!limited) this.noteOpencodeRunOk();
    else this.noteOpencodeFreeLimit(r.out);
    const verdict = parseReviewVerdict(r.out);
    if (verdict) {
      try { board.do(reviewerActor(task.id, n), { type: 'review', task: task.id, verdict: verdict.verdict, reason: verdict.reason }); this.kick(); return; }
      catch (e) { this.deps.warn(`free reviewer verdict for ${task.id}#${n} refused: ${String(e)}`); }
    }
    const detail = `free run ${name} exited ${r.code}: ${r.out.trim().slice(-600)}`;
    if (!retry) {
      board.do('system', { type: 'notice', task: task.id, text: `The reviewer of ${task.id}#${n} ended without a verdict (${detail}); retrying once on the free route.`.slice(0, 1500) });
      try { this.startOpencodeReviewer(task, n, d, chosen, cwd, true); }
      catch (e) { this.deps.warn(`free reviewer retry for ${task.id}#${n}: ${String(e)}`); this.escalateReviewer(task.id, n, `${detail}; retry could not start: ${String(e instanceof Error ? e.message : e)}`); }
      this.kick(); return;
    }
    if (limited && !task.reviewer?.model && !this.settings().freeOnly) {
      board.do('system', { type: 'notice', task: task.id, text: `The reviewer of ${task.id}#${n} ended without a verdict (${detail}); the free limit was hit, falling back to a Pi reviewer.`.slice(0, 1500) });
      try { await this.startPiReviewer(task, n, d, cwd, this.piReviewerChoice()); }
      catch (e) { this.escalateReviewer(task.id, n, `${detail}; Pi fallback could not start: ${String(e instanceof Error ? e.message : e)}`); }
      this.kick(); return;
    }
    this.escalateReviewer(task.id, n, detail);
    this.kick();
  }
  /** A reviewer gave no verdict even after its retry: say so on the board (the orchestrator's exception) and leave the owner a to-do. */
  private escalateReviewer(taskId: string, n: number, detail: string) {
    const board = this.open();
    board.do('system', { type: 'notice', task: taskId, text: `The reviewer of ${taskId}#${n} ended without a verdict: ${detail}`.slice(0, 1500) });
    board.do('system', { type: 'todo', task: taskId, text: `${taskId}#${n}: reviewer ended without a verdict twice and no verdict was recorded (${detail}); escalated for a human decision.`.slice(0, 1500) });
  }
  integrate(id: string): Promise<string> | string {
    if (!this.deps.workspace) throw new BoardRefusal('Integration needs worker clones, which this Pi has not set up.');
    const task = this.open().state.tasks.get(id);
    if (!task) throw new BoardRefusal(`No task ${id}.`);
    return this.deps.workspace.integrate(task);
  }
  /** Records accepted work that is already on its repository's branch as landed, by hand: the reviewed commit is verified
   * against the branch tip (the same commit, or the same patch under another sha), the caller's reason is recorded, and
   * nothing is merged or pushed. Work that is not there is refused. A hand-rebased commit whose patch was edited by
   * conflict fixes (so patch-id differs) may be named in the call — the `landedSha` argument, or in the reason
   * (`rebased as <sha>`); it is recorded only if that sha is an ancestor of the branch tip and touches every file the
   * accepted commit touched, otherwise refused as work that is not there. */
  markLanded(id: string, reason: string, actor: 'lead' | 'orchestrator' = 'orchestrator', landedSha?: string): string {
    if (!reason?.trim()) throw new BoardRefusal('Marking a task landed by hand needs a recorded reason.');
    const board = this.open(), now = board.state.tasks.get(id);
    if (!now) throw new BoardRefusal(`No task ${id}.`);
    if (now.state !== 'accepted') throw new BoardRefusal(`${id} is not accepted.`);
    if (now.landed) return `${id} already landed at ${now.landed}.`;
    const e = now.evidence;
    if (e?.kind !== 'commit') throw new BoardRefusal(`${id} has no commit to verify against its branch; marking landed by hand is for accepted repository work already on the branch.`);
    if (!now.repo) throw new BoardRefusal(`${id} has no repository branch to verify against.`);
    const source = repoPath(now.repo.path);
    if (!tryGit(source, 'rev-parse', '--git-dir')) throw new BoardRefusal(`${source} is not a git repository.`);
    const target = tryGit(source, 'rev-parse', '--verify', `${now.repo.branch}^{commit}`);
    if (!target) throw new BoardRefusal(`No branch ${now.repo.branch} in ${source}.`);
    if (tryGit(source, 'cat-file', '-e', `${e.sha}^{commit}`) === undefined) tryGit(source, 'fetch', '-q', e.repo, e.sha);
    const named = landedSha?.trim() || landedShaNamedIn(reason);
    let present: string | undefined;
    if (named) {
      if (!/^[0-9a-fA-F]{7,40}$/.test(named)) throw new BoardRefusal(`${id} is not on ${now.repo.branch}: named landed commit ${named} is not a commit sha; integrate it instead.`);
      let resolved = tryGit(source, 'rev-parse', '--verify', `${named}^{commit}`);
      if (!resolved) { tryGit(source, 'fetch', '-q', e.repo, named); resolved = tryGit(source, 'rev-parse', '--verify', `${named}^{commit}`); }
      if (!resolved) throw new BoardRefusal(`${id} is not on ${now.repo.branch}: named landed commit ${named} is not in ${source}; integrate it instead.`);
      if (tryGit(source, 'merge-base', '--is-ancestor', resolved, target) === undefined)
        throw new BoardRefusal(`${id} is not on ${now.repo.branch}: named landed commit ${resolved.slice(0, 10)} is not an ancestor of ${target.slice(0, 10)}; integrate it instead.`);
      const expected = e.files.length ? e.files : commitFiles(source, e.sha), touched = commitFiles(source, resolved);
      const missing = expected.filter(f => !touched.includes(f));
      if (missing.length)
        throw new BoardRefusal(`${id} is not on ${now.repo.branch}: named landed commit ${resolved.slice(0, 10)} does not touch every file the accepted commit ${e.sha.slice(0, 10)} touched (missing ${missing.join(', ')}); integrate it instead.`);
      present = resolved;
    } else {
      present = containedSha(source, e.sha, target);
      if (!present) throw new BoardRefusal(`${id} is not on ${now.repo.branch}: commit ${e.sha.slice(0, 10)} is neither on ${target.slice(0, 10)} nor the same patch as a commit there; integrate it instead.`);
    }
    board.do(actor, { type: 'landed', task: id, sha: present, reason: reason.trim() });
    return `${id} marked landed at ${present.slice(0, 10)} on ${now.repo.branch} (${reason.trim()}); nothing merged or pushed.`;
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
        if (block.pause) return this.waitOutFiveHour(binding, model?.provider, block); // no hard cap on the 5h meter: pause, resume after the reset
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
    this.closed = true; this.dog?.stop();
    for (const live of this.opencodeLive.values()) killOpencodeProcessGroup(live);
    this.opencodeLive.clear(); this.opencodeWorkerBriefs.clear(); this.heldReviewers.clear();
    await this.serial.run(async () => {});
    await this.relayMemory?.close();
  }
}
