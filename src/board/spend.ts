/** The swarm's spend and quota limit, narrow and honest about what it sees. It meters only runs the board starts (workers,
 * reviewers, the relay) and the relay's summaries: every model request of those runs goes through a gated model runtime, so a
 * denied request never reaches the network. It does NOT see the main chat, nor anything a shell starts (pi -p, agy, opencode):
 * those are unmetered and shown as such. Pi's before_provider_request is not used: Pi swallows a handler's throw there and sends
 * the request anyway.
 * Cost is Pi's normalized public API price per request (the model's price table), not a bill; a request with tokens but no
 * price counts as unpriced, never as zero. Shared subscription quota is one reading for the whole account, shown beside the
 * swarm, never split across tasks. */
import { execFileSync } from 'node:child_process';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { UsageEntry } from '../usage.ts';
import type { Board } from './board.ts';
import { freeGb } from './workspace.ts';
import type { SwarmSettings } from './settings.ts';
import type { BlockReason, Task } from './types.ts';

export const COVERAGE = 'board runs only; not the main chat or shell-started pi -p/agy/opencode';
export type Block = { reason: Extract<BlockReason, 'quota' | 'disk' | 'spend_cap' | 'meter_unreadable'>; note: string };
export interface Spent { usd: number; tokens: number; cacheRead: number; unknown: number }
const zero = (): Spent => ({ usd: 0, tokens: 0, cacheRead: 0, unknown: 0 });

/** A quota reading: the highest percent used across the account's windows, and when it was taken. */
export interface QuotaReading { percent: number; at: string }
/** Runs the quota command (it prints JSON with 'percent' or 'windows': { name: { percent } }, and 'ts'); undefined if unreadable. */
export function readQuota(command: string): QuotaReading | undefined {
  try {
    const data = JSON.parse(execFileSync('bash', ['-c', command], { encoding: 'utf8', timeout: 10_000 }));
    const windows: number[] = typeof data.percent === 'number' ? [data.percent] : Object.values(data.windows ?? {}).map((w: any) => w?.percent).filter((p: unknown) => typeof p === 'number');
    if (!windows.length || typeof data.ts !== 'string' || !Number.isFinite(Date.parse(data.ts))) return undefined;
    return { percent: Math.max(...windows), at: data.ts };
  } catch { return undefined; }
}

export class Spend {
  private quota: { reading?: QuotaReading; checked: number } = { checked: 0 };
  constructor(private readonly board: () => Board, private readonly usage: () => readonly UsageEntry[], private readonly settings: () => SwarmSettings,
    private readonly runTask: (runId: string) => string | undefined, private readonly now = () => Date.now()) {}
  /** What each task's runs spent, from the usage ledger. */
  byTask() {
    const totals = new Map<string, Spent>();
    for (const e of this.usage()) {
      const task = e.runId ? this.runTask(e.runId) : undefined;
      if (!task) continue;
      const t = totals.get(task) ?? zero(); totals.set(task, t);
      const tokens = e.usage.input + e.usage.output + e.usage.cacheRead + e.usage.cacheWrite;
      t.tokens += tokens; t.cacheRead += e.usage.cacheRead; t.usd += e.usage.cost.total;
      if (tokens > 0 && e.usage.cost.total === 0) t.unknown++;
    }
    return totals;
  }
  total() {
    const all = zero();
    for (const t of this.byTask().values()) { all.usd += t.usd; all.tokens += t.tokens; all.cacheRead += t.cacheRead; all.unknown += t.unknown; }
    return all;
  }
  private quotaReading() {
    const { quotaCommand } = this.settings();
    if (!quotaCommand) return undefined;
    if (this.now() - this.quota.checked > 60_000) this.quota = { reading: readQuota(quotaCommand), checked: this.now() };
    return this.quota.reading;
  }
  /** Why a new run, or another request of a running one, may not go ahead now; undefined when it may. */
  check(task: Task | undefined, { starting = false } = {}): Block | undefined {
    const s = this.settings();
    if (starting) for (const path of [s.cloneRoot, '/']) {
      const free = freeGb(path);
      if (free < s.minFreeGb) return { reason: 'disk', note: `${free.toFixed(1)} GB free on ${path}, under the ${s.minFreeGb} GB limit.` };
    }
    if (s.quotaCommand) {
      const q = this.quotaReading();
      if (!q) return { reason: 'meter_unreadable', note: `The quota command gave no reading: ${s.quotaCommand}` };
      const age = (this.now() - Date.parse(q.at)) / 60_000;
      if (age > s.quotaMaxAgeMinutes) return { reason: 'meter_unreadable', note: `The newest quota reading is ${Math.round(age)} minutes old.` };
      if (q.percent >= s.quotaStopPercent) return { reason: 'quota', note: `Subscription quota at ${q.percent}% (stop at ${s.quotaStopPercent}%).` };
    }
    const spent = this.byTask();
    if (s.capUsd !== undefined) {
      // Live attempts reserve room too, so parallel starts cannot all squeeze under the cap at once.
      const live = [...this.board().state.tasks.values()].filter(t => t.attempts.some(a => a.state === 'running' || a.state === 'silent')).length;
      let usd = 0; for (const t of spent.values()) usd += t.usd;
      const reserve = (live + (starting ? 1 : 0)) * (s.reserveUsd ?? 0);
      if (usd + reserve >= s.capUsd) return { reason: 'spend_cap', note: `The swarm spent $${usd.toFixed(2)} (+$${reserve.toFixed(2)} reserved for running work) of its $${s.capUsd} cap.` };
    }
    if (task?.capUsd !== undefined) {
      const usd = spent.get(task.id)?.usd ?? 0;
      if (usd >= task.capUsd) return { reason: 'spend_cap', note: `${task.id} spent $${usd.toFixed(2)} of its $${task.capUsd} cap.` };
    }
    return undefined;
  }
  /** The quota reading as shown on the board. */
  quotaText() {
    if (!this.settings().quotaCommand) return 'quota not metered (no quota command set)';
    const q = this.quotaReading();
    return q ? `quota ${q.percent}% at ${q.at}` : 'quota reading unavailable';
  }
}

const REQUESTS = new Set(['stream', 'streamSimple', 'streamDeferred']), CALLS = new Set(['complete', 'completeSimple', 'classify', 'generateImages']);
/** A model runtime whose every request first asks 'denied'; a denied request ends as a model error and never goes out. */
export function gatedRuntime<R extends object>(base: R, denied: () => string | undefined): R {
  const refusal = (model: { api?: string; provider?: string; id?: string } | undefined, why: string): AssistantMessage => ({ role: 'assistant', content: [], api: model?.api as never, provider: model?.provider ?? '',
    model: model?.id ?? '', stopReason: 'error', errorMessage: `Swarm limit: ${why}`, timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  return new Proxy(base, { get(target, key, _receiver) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    if (typeof key === 'string' && REQUESTS.has(key)) return (model: never, ...rest: unknown[]) => {
      const why = denied();
      if (!why) return (value as Function).call(target, model, ...rest);
      const stream = createAssistantMessageEventStream(), message = refusal(model, why);
      queueMicrotask(() => { stream.push({ type: 'error', reason: 'error', error: message }); stream.end(); });
      return stream;
    };
    if (typeof key === 'string' && CALLS.has(key)) return (model: never, ...rest: unknown[]) => {
      const why = denied();
      return why ? Promise.reject(new Error(`Swarm limit: ${why}`)) : (value as Function).call(target, model, ...rest);
    };
    return value.bind(target);
  } });
}
