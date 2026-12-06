/** The swarm's spend and quota limit, narrow and honest about what it sees. It meters only runs the board starts (workers,
 * reviewers, the relay) and the relay's summaries: every model request of those runs goes through a gated model runtime, so a
 * denied request never reaches the network. It does NOT see the main chat, nor anything a shell starts (pi -p, agy, opencode):
 * those are unmetered and shown as such. Pi's before_provider_request is not used: Pi swallows a handler's throw there and sends
 * the request anyway.
 * Cost is Pi's normalized public API price per request (the model's price table), not a bill; a request with tokens but no
 * price counts as unpriced, never as zero. Shared subscription quota is one reading per subscription service, shown beside the
 * swarm, never split across tasks; a run is gated by its own model's service only. */
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { UsageEntry } from '../usage.ts';
import type { Board } from './board.ts';
import { cleanJunk, diskNote } from './disk.ts';
import { freeGb } from './workspace.ts';
import type { SwarmSettings } from './settings.ts';
import type { BlockReason, Task } from './types.ts';

export const COVERAGE = 'board runs only; not the main chat or shell-started pi -p/agy/opencode';
/** `pause`: only the service's 5-hour meter is near its limit: running work on it pauses at a safe point and the board resumes it after the reset; new starts wait. */
export type Block = { reason: Extract<BlockReason, 'quota' | 'disk' | 'spend_cap' | 'meter_unreadable'>; note: string; pause?: { service: string } };
export interface Spent { usd: number; tokens: number; cacheRead: number; unknown: number }
const zero = (): Spent => ({ usd: 0, tokens: 0, cacheRead: 0, unknown: 0 });

/** A quota reading and when it was taken: either one plain percent for everything, or each window's percent by
 * '<service>.<window>' (a service is a subscription, such as claude; settings.quotaServices maps a model provider to it). */
export type QuotaReading = { at: string } & ({ percent: number; windows?: undefined } | { percent?: undefined; windows: Record<string, number> });
/** The nearest existing ancestor of path: a path that does not exist yet lives on its parent's filesystem. */
const nearestExisting = (path: string) => { let at = resolve(path); while (!existsSync(at)) at = resolve(at, '..'); return at; };
/** The device holding path (or its nearest existing parent), or undefined when it cannot be read. */
const deviceOf = (path: string): number | undefined => { try { return statSync(nearestExisting(path)).dev; } catch { return undefined; } };
/** Runs the quota command (it prints JSON with 'percent' or 'windows': { name: { percent } }, and 'ts'); undefined if unreadable. */
export function readQuota(command: string): QuotaReading | undefined {
  try {
    const data = JSON.parse(execFileSync('bash', ['-c', command], { encoding: 'utf8', timeout: 10_000 }));
    if (typeof data.ts !== 'string' || !Number.isFinite(Date.parse(data.ts))) return undefined;
    if (typeof data.percent === 'number') return { percent: data.percent, at: data.ts };
    const windows = Object.fromEntries(Object.entries(data.windows ?? {}).map(([k, w]: [string, any]) => [k, w?.percent]).filter(([, p]) => typeof p === 'number'));
    return Object.keys(windows).length ? { windows, at: data.ts } : undefined;
  } catch { return undefined; }
}
/** The provider of a model named as provider/id. */
export const providerOf = (model: string | undefined) => model?.includes('/') ? model.slice(0, model.indexOf('/')) : undefined;
/** The quota percent that gates a run of this provider: a plain reading's percent, else the highest window of the provider's own
 * service; a provider with no service, or a service with no window in the reading, is unreadable, never unmetered. */
function quotaFor(q: QuotaReading, provider: string | undefined, services: Record<string, string>): { percent: number; service?: string; fiveHour?: number } | { unreadable: string } {
  if (q.percent !== undefined) return { percent: q.percent };
  const service = provider ? services[provider] : undefined;
  if (!service) return { unreadable: `No quota service is set for provider ${provider ?? '(unknown)'} (setting quotaServices).` };
  const mine = Object.entries(q.windows).filter(([k]) => k.split('.')[0] === service);
  // The 5-hour window has no hard cap: it is reported apart, so a high 5h alone pauses work rather than refusing it.
  const own = mine.filter(([k]) => k.split('.')[1] !== 'five_hour').map(([, p]) => p), five = mine.filter(([k]) => k.split('.')[1] === 'five_hour').map(([, p]) => p);
  return mine.length ? { percent: own.length ? Math.max(...own) : 0, service, ...five.length ? { fiveHour: Math.max(...five) } : {} } : { unreadable: `The quota reading has no window for ${service} (provider ${provider}).` };
}

export class Spend {
  private quota: { reading?: QuotaReading; checked: number } = { checked: 0 };
  constructor(private readonly board: () => Board, private readonly usage: () => readonly UsageEntry[], private readonly settings: () => SwarmSettings,
    private readonly runTask: (runId: string) => string | undefined, private readonly now = () => Date.now(),
    /** Receipts of free opencode runs: $0, counted by tokens; a run without a count shows as unknown, never as zero tokens. */
    private readonly free: () => readonly { task: string; tokens?: { input: number; output: number } }[] = () => [],
    /** Disk: free space and the board's own cleanup (both faked in tests); `logFreed` says what a cleanup deleted. */
    private readonly disk: { free?: (path: string) => number; cleanup?: () => string[]; logFreed?: (lines: string[]) => void } = {}) {}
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
    for (const r of this.free()) {
      const t = totals.get(r.task) ?? zero(); totals.set(r.task, t);
      if (r.tokens) t.tokens += r.tokens.input + r.tokens.output; else t.unknown++;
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
  check(task: Task | undefined, { starting = false, provider, free = false }: { starting?: boolean; provider?: string; free?: boolean } = {}): Block | undefined {
    const s = this.settings();
    if (starting) {
      // Cleanup only ever frees the clone root's own filesystem; a low '/' on another device is reported, never "cleaned".
      const cloneDevice = deviceOf(s.cloneRoot);
      const canClean = (path: string) => cloneDevice !== undefined && deviceOf(path) === cloneDevice;
      const note = diskNote([s.cloneRoot, '/'], { minFreeGb: s.minFreeGb, stopFreeGb: s.stopFreeGb, canClean }, this.disk.free ?? freeGb, this.disk.cleanup ?? (() => cleanJunk(this.board().state, s.cloneRoot, Date.now())), this.disk.logFreed);
      if (note) return { reason: 'disk', note };
    }
    if (s.quotaCommand && !free) { // A verified free opencode run uses no subscription: only disk and the board's own caps apply.
      const q = this.quotaReading();
      if (!q) return { reason: 'meter_unreadable', note: `The quota command gave no reading: ${s.quotaCommand}` };
      const age = (this.now() - Date.parse(q.at)) / 60_000;
      if (age > s.quotaMaxAgeMinutes) return { reason: 'meter_unreadable', note: `The newest quota reading is ${Math.round(age)} minutes old.` };
      const own = quotaFor(q, provider, s.quotaServices);
      if ('unreadable' in own) return { reason: 'meter_unreadable', note: own.unreadable };
      if (own.percent < s.quotaStopPercent && own.fiveHour !== undefined && own.fiveHour >= s.quotaStopPercent)
        return { reason: 'quota', pause: { service: own.service! }, note: `${own.service} 5h meter at ${own.fiveHour}% (pause at ${s.quotaStopPercent}%); work resumes after its reset.` };
      if (own.percent >= s.quotaStopPercent) return { reason: 'quota', note: `Subscription quota${own.service ? ` (${own.service})` : ''} at ${own.percent}% (stop at ${s.quotaStopPercent}%).` };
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
    if (!q) return 'quota reading unavailable';
    if (q.percent !== undefined) return `quota ${q.percent}% · read ${q.at.slice(11, 16)}`;
    // Each service with each of its windows, short: 'claude 5h 0% wk 17% · plus 5h 36% wk 20%'.
    const by = new Map<string, string[]>(), short: Record<string, string> = { five_hour: '5h', weekly: 'wk', monthly: 'mo', daily: 'day' };
    for (const [k, p] of Object.entries(q.windows)) {
      const [service, window = ''] = k.split('.');
      by.set(service, [...by.get(service) ?? [], `${short[window] ?? window} ${Math.round(p)}%`]);
    }
    return `${[...by].map(([service, w]) => `${service} ${w.join(' ')}`).join(' · ')} · read ${q.at.slice(11, 16)}`;
  }
}

const REQUESTS = new Set(['stream', 'streamSimple', 'streamDeferred']), CALLS = new Set(['complete', 'completeSimple', 'classify', 'generateImages']);
/** A model runtime whose every request first asks 'denied'; a denied request ends as a model error and never goes out. */
export function gatedRuntime<R extends object>(base: R, denied: (model?: { provider?: string }) => string | undefined | Promise<string | undefined>): R {
  const refusal = (model: { api?: string; provider?: string; id?: string } | undefined, why: string): AssistantMessage => ({ role: 'assistant', content: [], api: model?.api as never, provider: model?.provider ?? '',
    model: model?.id ?? '', stopReason: 'error', errorMessage: `Swarm limit: ${why}`, timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  return new Proxy(base, { get(target, key, _receiver) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    if (typeof key === 'string' && REQUESTS.has(key)) return (model: never, ...rest: unknown[]) => {
      const why = denied(model);
      if (!why) return (value as Function).call(target, model, ...rest);
      if (typeof why !== 'string') { // A pause: wait here (the request has not gone out), then send it, or end it as a refusal.
        const out = createAssistantMessageEventStream();
        void why.then(async refused => {
          if (refused) { out.push({ type: 'error', reason: 'error', error: refusal(model, refused) }); out.end(); return; }
          for await (const event of (value as Function).call(target, model, ...rest)) out.push(event);
          out.end();
        }).catch(error => { out.push({ type: 'error', reason: 'error', error: refusal(model, String(error)) }); out.end(); });
        return out;
      }
      const stream = createAssistantMessageEventStream(), message = refusal(model, why);
      queueMicrotask(() => { stream.push({ type: 'error', reason: 'error', error: message }); stream.end(); });
      return stream;
    };
    if (typeof key === "string" && CALLS.has(key)) return async (model: never, ...rest: unknown[]) => {
      const why = await denied(model);
      return why ? Promise.reject(new Error(`Swarm limit: ${why}`)) : (value as Function).call(target, model, ...rest);
    };
    return value.bind(target);
  } });
}
