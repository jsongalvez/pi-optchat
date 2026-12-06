/** The watchdog: plain code on a timer, no model. "Silent" means no observed progress past a timer, nothing more: a quiet
 * attempt may be working, so it is marked silent (the orchestrator hears once), and fenced only past a longer deadline. It also
 * expires questions past their deadline, reconciles attempts whose run is gone (after a restart or a crash), nudges the
 * orchestrator once about ready work nobody runs, and puts a limit that blocks runnable work in front of the owner once. With no
 * open work it does nothing; it costs no model call. */
import type { Children } from '../agents.ts';
import type { Swarm } from './swarm.ts';
import type { Block } from './spend.ts';
import { deadlockedDeps, ready } from './reduce.ts';
import { killOpencodeProcessGroup, opencodeAlive } from './opencode.ts';
import type { SwarmSettings } from './settings.ts';
import type { Task } from './types.ts';
const LIMITS = new Set(['quota', 'disk', 'spend_cap', 'meter_unreadable']);

export interface WatchDeps { swarm: Swarm; children: () => Children; settings: () => SwarmSettings; limit: (task?: Task) => Block | undefined; now?: () => number; warn: (text: string) => void }
const UNBOUND_MS = 5 * 60_000;

export class Watchdog {
  private timer: NodeJS.Timeout | undefined;
  private readonly nudged = new Set<string>();
  /** Queued tasks already reported deadlocked, by task and cancelled dependency, so each is said once. */
  private readonly deadlocked = new Set<string>();
  /** Free-limit holds already woken about, by their expiry, so ready work is woken once per hold. */
  private readonly holdWoken = new Set<number>();
  private told: string | undefined;
  constructor(private readonly deps: WatchDeps) {}
  start() {
    this.stop();
    this.timer = setInterval(() => { try { this.tick(); } catch (error) { this.deps.warn(`Watchdog: ${String(error)}`); } }, this.deps.settings().watchSeconds * 1000);
    this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
  /** One look. Returns what it did, for tests and the log. */
  tick(): string[] {
    const board = this.deps.swarm.opened, did: string[] = [];
    if (!board) return did;
    const now = this.deps.now?.() ?? Date.now(), s = this.deps.settings(), children = this.deps.children();
    const open = [...board.state.tasks.values()].filter(t => t.state !== 'accepted' && t.state !== 'cancelled');
    for (const task of open) {
      const a = task.attempts.at(-1);
      if (a?.state === 'paused') { // Waiting out a limit: no silent/fence timers. A Pi worker resumes in place after the 5h reset; a headless worker paused by a free-limit 429 restarts (one probe) after its backoff.
        if (a.run?.startsWith('oc-')) {
          if (!this.deps.swarm.hasOpencodeWorkerBrief?.(a.run)) { board.do('system', { type: 'attempt_end', task: task.id, attempt: a.n, outcome: 'failed', note: `its paused opencode run ${a.run} cannot be restarted here (no stored brief after a restart); a new attempt is needed` }); did.push(`ended ${task.id}#${a.n}`); }
          else if (a.pause?.until && now >= Date.parse(a.pause.until) && this.deps.swarm.resumeOpencodeWorker?.(task.id, a.n)) did.push(`resumed ${task.id}#${a.n}`);
          continue;
        }
        const live = a.run ? children.live(a.run) : undefined;
        if (!live || !['running', 'waiting', 'paused', 'stopping'].includes(live.info.state)) { board.do('system', { type: 'attempt_end', task: task.id, attempt: a.n, outcome: 'failed', note: `its run ${a.run} is gone while paused` }); did.push(`ended ${task.id}#${a.n}`); }
        else if (this.deps.limit(task) === undefined) { board.do('system', { type: 'resume', task: task.id, attempt: a.n }); did.push(`resumed ${task.id}#${a.n}`); }
        continue;
      }
      if (!a || (a.state !== 'running' && a.state !== 'silent')) continue;
      if (a.run?.startsWith('oc-')) { // headless free opencode worker: liveness is its process plus its stdout JSON events, never a Pi run
        const proc = this.deps.swarm.opencodeLive.get(a.run);
        if (!proc) { board.do('system', { type: 'attempt_end', task: task.id, attempt: a.n, outcome: 'failed', note: `its opencode process ${a.run} is gone` }); did.push(`ended ${task.id}#${a.n}`); continue; }
        if (!opencodeAlive(proc)) continue; // exited on its own: its end handler records the submit, pause or failure next; do not double-end it here
        const progressAt = Date.parse(a.progress);
        const signalAt = (proc.events ?? 0) > 0 ? (proc.lastEventAt ?? proc.updated) : proc.updated;
        const quiet = now - Math.max(progressAt, signalAt, proc.startedAt ?? 0);
        if ((proc.events ?? 0) > 0 && proc.lastEventAt && proc.lastEventAt > progressAt && now - progressAt > 1000) { board.do('system', { type: 'progress', task: task.id, attempt: a.n }); did.push(`progress ${task.id}#${a.n}`); }
        else if (a.state === 'silent' && signalAt > progressAt && now - signalAt < s.silentMinutes * 60_000) { board.do('system', { type: 'progress', task: task.id, attempt: a.n }); did.push(`progress ${task.id}#${a.n}`); }
        else if (quiet > s.fenceMinutes * 60_000) { board.do('system', { type: 'fence', task: task.id, attempt: a.n, reason: `no progress for ${Math.round(quiet / 60_000)} minutes` }); killOpencodeProcessGroup(proc); did.push(`fenced ${task.id}#${a.n}`); }
        else if (a.state === 'running' && quiet > s.silentMinutes * 60_000) { board.do('system', { type: 'silent', task: task.id, attempt: a.n }); did.push(`silent ${task.id}#${a.n}`); }
        continue;
      }
      const live = a.run ? children.live(a.run) : undefined, record = a.run ? children.history.records.get(a.run) : undefined;
      if (!a.run) {
        if (now - Date.parse(a.started) > UNBOUND_MS) { board.do('system', { type: 'fence', task: task.id, attempt: a.n, reason: 'no run was started for it (Pi stopped between claim and start?)' }); did.push(`fenced ${task.id}#${a.n}: unbound`); }
        continue;
      }
      if (!live || !['running', 'waiting', 'paused', 'stopping'].includes(live.info.state)) {
        // The run is gone (ended without the board hearing, or Pi restarted and did not resume it): the attempt ends here.
        board.do('system', { type: 'attempt_end', task: task.id, attempt: a.n, outcome: record?.state === 'completed' ? 'finished' : 'failed', note: `its run ${a.run} is ${record?.state ?? 'missing'} and not running` });
        did.push(`ended ${task.id}#${a.n}`); continue;
      }
      const last = Math.max(Date.parse(a.progress), live.updated);
      if (a.state === 'silent' && live.updated > Date.parse(a.progress) && now - live.updated < s.silentMinutes * 60_000) {
        board.do('system', { type: 'progress', task: task.id, attempt: a.n }); did.push(`progress ${task.id}#${a.n}`);
      } else if (now - last > s.fenceMinutes * 60_000) {
        board.do('system', { type: 'fence', task: task.id, attempt: a.n, reason: `no progress for ${Math.round((now - last) / 60_000)} minutes` });
        void children.stop(a.run).catch(() => {}); did.push(`fenced ${task.id}#${a.n}`);
      } else if (a.state === 'running' && now - last > s.silentMinutes * 60_000) {
        board.do('system', { type: 'silent', task: task.id, attempt: a.n }); did.push(`silent ${task.id}#${a.n}`);
      }
    }
    // A queued task whose dependency was already cancelled (a journal loaded from disk) can never start: say so once.
    for (const t of open) {
      if (t.state !== 'queued') continue;
      const dead = deadlockedDeps(board.state, t);
      if (!dead.length) continue;
      const key = `${t.id}:${dead.join(',')}`;
      if (this.deadlocked.has(key)) continue;
      this.deadlocked.add(key);
      board.do('system', { type: 'notice', task: t.id, text: `${t.id} is queued but deadlocked: dependency ${dead.join(', ')} is cancelled. Cancel or recreate it.` });
      did.push(`deadlocked ${t.id}`);
    }
    // A task blocked by a limit that has cleared goes back to waiting for a new attempt, and the orchestrator hears it once.
    for (const t of open) if (t.state === 'blocked' && t.blocked && LIMITS.has(t.blocked.reason) && !this.deps.limit(t)) {
      const reason = t.blocked.reason;
      board.do('system', { type: 'unblock', task: t.id });
      board.do('system', { type: 'notice', task: t.id, text: `${t.id} is unblocked: its ${reason} limit cleared.` }); did.push(`unblocked ${t.id}`);
    }
    for (const q of board.state.questions.values()) if (!q.answered && !q.expired && Date.parse(q.deadline) < now) { board.do('system', { type: 'expire', question: q.id }); did.push(`expired ${q.id}`); }
    // Ready work with nobody on it, and no item about it waiting for the orchestrator: one nudge per task and state.
    const waiting = new Set(board.pending(to => to === 'orchestrator').map(d => d.task));
    const runnable = open.filter(t => (t.state === 'queued' || t.state === 'sent_back') && ready(board.state, t) && !board.state.hold);
    const idle = runnable.filter(t => !waiting.has(t.id));
    const limit = runnable.length ? this.deps.limit() : undefined;
    // A free-limit hold that has just expired wakes ready work once (its first start is the probe), even if it was nudged before the hold.
    const hold = this.deps.swarm.opencodeHold?.();
    if (hold && now >= hold.until && !hold.probing && idle.length && !this.holdWoken.has(hold.until)) {
      this.holdWoken.add(hold.until);
      for (const t of idle) { board.do('system', { type: 'notice', task: t.id, text: `${t.id} is ${t.state} and ready: the opencode free-limit hold expired, so a start may probe the free tier again (one at a time).` }); did.push(`hold-expired ${t.id}`); }
    }
    if (limit) {
      const text = `Swarm work is waiting but blocked (${limit.reason}): ${limit.note}`;
      if (this.told !== limit.reason && ![...board.state.todos.values()].some(t => t.text === text)) { board.do('system', { type: 'todo', text }); did.push(`todo ${limit.reason}`); }
      this.told = limit.reason;
    } else {
      this.told = undefined;
      // While the orchestrator runs it may be starting these right now: no nudge.
      for (const t of this.deps.swarm.relayBusy ? [] : idle) {
        const key = `${t.id}:${t.state}:${t.attempts.length}`;
        if (this.nudged.has(key)) continue;
        this.nudged.add(key);
        board.do('system', { type: 'notice', task: t.id, text: `${t.id} is ${t.state} and ready, and nobody is working on it.` }); did.push(`nudged ${t.id}`);
      }
    }
    this.deps.swarm.kick();
    return did;
  }
}
