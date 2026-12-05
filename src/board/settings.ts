/** The swarm's own settings, in one file beside its board (swarm/settings.json), read on each use. Unset fields take the defaults
 * below; a damaged file is refused, never read as defaults. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { record } from '../core/cache.ts';
import { atomicWrite } from '../store.ts';
import type { RepoCommands } from './workspace.ts';

export interface SwarmSettings {
  /** The relay's model as provider/id, with its thinking level. Unset: the newest Anthropic Opus logged in, at medium. */
  relay?: { model: string; thinking: string };
  /** The model for a worker or reviewer whose task sets none (provider/id with thinking). Unset: anthropic/claude-sonnet-5-5, medium. */
  worker?: { model: string; thinking: string }; reviewer?: { model: string; thinking: string };
  /** Normalized public API dollars the whole swarm may spend; a task's own cap_usd applies on top. Unset: no swarm cap. */
  capUsd?: number;
  /** Minutes without observed progress before an attempt is marked silent, and before a silent one is fenced. */
  silentMinutes: number; fenceMinutes: number;
  /** Free disk (GB) below which the board deletes its own junk first (landed or cancelled clones, scratch dirs), on the clone root
   * and on /; and the floor (`stopFreeGb`) under which, even after that, no new run or clone starts. */
  minFreeGb: number; stopFreeGb: number;
  /** Shared subscription quota: a command printing one JSON reading (see spend.ts), the percent at which new runs stop (for a 5h window: running
   * work pauses and resumes after the reset; weekly/monthly windows still stop it), and how
   * old a reading may be (minutes) before it counts as unreadable. Unset command: quota is shown as not metered. */
  quotaCommand?: string; quotaStopPercent: number; quotaMaxAgeMinutes: number;
  /** Model provider -> the quota service ('<service>.<window>' in the reading) its runs are gated by. A provider missing here is
   * blocked as meter_unreadable while a quota command is set. Replaces the default map whole when set. */
  quotaServices: Record<string, string>;
  /** Where writers' clones go (each its own git clone; never a worktree of a live checkout). */
  cloneRoot: string;
  /** How often the watchdog looks, in seconds. */
  watchSeconds: number;
  /** Dollars each running attempt reserves against capUsd, so parallel starts cannot all fit under it at once. */
  reserveUsd?: number;
  /** Per repository path: commands for a fresh clone (bootstrap), after a merge (derive) and before a push (test). */
  repos?: Record<string, RepoCommands>;
  /** Extra opencode model ids (without 'opencode/') that cost nothing; ids ending -free always count. Such workers skip the quota stop. */
  freeModels?: string[];
  /** When true, every worker and reviewer runs on settings.worker/settings.reviewer (both must be free opencode models, else the file
   * is refused), even when a task or a start pins a paid model: that pin is logged once at the start and never run. Default false. */
  freeOnly?: boolean;
  /** Most opencode workers running at once. */
  opencodeConcurrency: number;
}
export const DEFAULTS: SwarmSettings = { silentMinutes: 20, fenceMinutes: 90, minFreeGb: 3, stopFreeGb: 1, quotaStopPercent: 90, quotaMaxAgeMinutes: 30,
  quotaServices: { anthropic: 'claude', 'opencode-go': 'go', 'openai-codex': 'plus' }, cloneRoot: '/mnt/data/swarm-clones', watchSeconds: 60, opencodeConcurrency: 2, freeOnly: false };

/** The free opencode id named by 'opencode/<id>' (settings-local twin of opencode.ts freeOpencodeId, kept here so settings need not
 * import the runner): id ends -free, or is listed in freeModels. */
const freeIdOf = (model: string | undefined, freeModels?: string[]): string | undefined => {
  if (!model?.startsWith('opencode/')) return undefined;
  const id = model.slice('opencode/'.length).split('#')[0];
  return /^[\w.-]+$/.test(id) && (id.endsWith('-free') || freeModels?.includes(id)) ? id : undefined;
};

const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export function readSettings(boardDir: string): SwarmSettings {
  const file = join(boardDir, 'settings.json');
  if (!existsSync(file)) return { ...DEFAULTS };
  const saved: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!record(saved)) throw new Error(`${file} is not a JSON object.`);
  for (const [k, v] of Object.entries(saved)) {
    const expected = k === 'relay' || k === 'freeModels' || k === 'worker' || k === 'reviewer' || k === 'repos' || k === 'quotaServices' ? 'object' : k === 'capUsd' || k === 'reserveUsd' ? 'number' : k === 'quotaCommand' ? 'string' : k === 'freeOnly' ? 'boolean' : k in DEFAULTS ? typeof (DEFAULTS as unknown as Record<string, unknown>)[k] : undefined;
    if (!expected) throw new Error(`${file}: unknown setting ${k}.`);
    if (typeof v !== expected || v === null) throw new Error(`${file}: ${k} must be a ${expected}.`);
    if (k === 'freeModels' && (!Array.isArray(v) || v.some(x => typeof x !== 'string'))) throw new Error(`${file}: freeModels must be a list of model ids.`);
    if (k === 'opencodeConcurrency' && (!Number.isInteger(v) || (v as number) < 1)) throw new Error(`${file}: opencodeConcurrency must be a whole number of at least 1.`);
    if (k === 'worker' || k === 'reviewer') {
      const { model, thinking } = v as Record<string, unknown>;
      if (typeof model !== 'string' || !/^[^/\s]+\/\S+$/.test(model)) throw new Error(`${file}: ${k}.model must be provider/id.`);
      if (typeof thinking !== 'string' || !THINKING.includes(thinking)) throw new Error(`${file}: ${k}.thinking must be one of ${THINKING.join(', ')}.`);
    }
  }
  const settings = { ...DEFAULTS, ...saved } as SwarmSettings;
  // freeOnly is a money guard, so it fails closed at the read: without a free opencode worker AND reviewer setting, nothing may run.
  if (settings.freeOnly) for (const role of ['worker', 'reviewer'] as const) {
    const set = settings[role];
    if (!set || !freeIdOf(set.model, settings.freeModels)) throw new Error(`${file}: freeOnly requires ${role} to be a free opencode model (opencode/<id ending -free>, or an id in freeModels), got ${set?.model ?? '(unset)'}.`);
  }
  return settings;
}

export const ROLE_DEFAULT = { model: 'anthropic/claude-sonnet-5-5', thinking: 'medium' };
/** The model a worker or reviewer runs: what the run or task sets, else the settings' worker/reviewer, else Sonnet; never the profile's
 * subagent default. Thinking comes from the same source as the model, except that a thinking set alone keeps the default model.
 * With freeOnly the settings' worker/reviewer wins over every set (the caller logs a paid pin once; readSettings has already refused
 * a non-free setting, so the returned model is always a free opencode one). */
export function roleChoice(boardDir: string, role: 'worker' | 'reviewer', ...sets: ({ model?: string; thinking?: string } | undefined)[]): { model: string; thinking?: string } {
  const settings = readSettings(boardDir);
  if (settings.freeOnly) { const base = settings[role]!; return { model: base.model, thinking: base.thinking }; }
  const model = sets.find(s => s?.model), thinking = sets.find(s => s?.thinking)?.thinking;
  if (model) return { model: model.model!, thinking: model.thinking ?? thinking };
  const base = settings[role] ?? ROLE_DEFAULT;
  return { model: base.model, thinking: thinking ?? base.thinking };
}

/** The reviewer a task runs on, resolving in order: freeOnly's settings reviewer; the task's own reviewer pin; a free settings
 * reviewer; the task's free worker model (so a free worker never quietly reviews on Sonnet); a paid settings reviewer; Sonnet.
 * A reviewer thinking set alone overrides the variant of whichever model this picks. */
export function reviewerChoice(boardDir: string, task: { worker?: { model?: string; thinking?: string }; reviewer?: { model?: string; thinking?: string } }): { model: string; thinking?: string } {
  const settings = readSettings(boardDir);
  if (settings.freeOnly) { const base = settings.reviewer!; return { model: base.model, thinking: base.thinking }; }
  if (task.reviewer?.model) return roleChoice(boardDir, 'reviewer', task.reviewer);
  const thinking = task.reviewer?.thinking, withThinking = ({ model, thinking: t }: { model: string; thinking?: string }) => thinking ? { model, thinking } : { model, thinking: t };
  const set = settings.reviewer;
  if (set && freeIdOf(set.model, settings.freeModels)) return withThinking({ ...set });
  const workerModel = task.worker?.model ?? settings.worker?.model;
  if (workerModel && freeIdOf(workerModel, settings.freeModels)) return withThinking({ model: workerModel, thinking: task.worker?.thinking ?? settings.worker?.thinking });
  if (set) return withThinking({ ...set });
  return withThinking({ ...ROLE_DEFAULT });
}

/** Sets the relay's model in settings.json, keeping every other key; creates the file if missing. A damaged file is refused, not overwritten. */
export function saveRelay(boardDir: string, relay: { model: string; thinking: string }) {
  readSettings(boardDir);
  const file = join(boardDir, 'settings.json');
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> : {};
  atomicWrite(file, `${JSON.stringify({ ...saved, relay }, null, 2)}\n`);
}

/** The relay's model choice: the setting, else the newest Opus with auth, at medium; else the profile's subagent default. */
export function relayChoice(boardDir: string, registry: Pick<ModelRegistry, 'getAvailable'>): { model?: string; thinking?: 'medium' | any } {
  const set = readSettings(boardDir).relay;
  if (set) return { model: set.model, thinking: set.thinking };
  const opus = registry.getAvailable().filter(m => m.provider === 'anthropic' && /opus/.test(m.id)).map(m => m.id).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
  return opus ? { model: `anthropic/${opus}`, thinking: 'medium' } : {};
}
