/** Free opencode workers: a board task whose worker model is opencode/<id> runs as a headless `opencode run` in the task's clone.
 * Only an exact free model (id ends -free, or listed in settings.freeModels) is allowed, and only if `opencode models` lists it
 * exactly; anything else fails closed (never a paid model, never a substitute). The worker commits in its clone; the board, not the
 * worker, submits that commit when the process exits 0. Tokens come from opencode's own step_finish events; with none, no receipt
 * is invented. Free runs are recorded at $0, tier 'free'. */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SwarmSettings } from './settings.ts';

export const OPENCODE_PREFIX = 'opencode/';
/** The exact free opencode model named by 'opencode/<id>' (a '#variant' is ignored), else undefined. Not a listing check. */
export function freeOpencodeId(model: string | undefined, settings: Pick<SwarmSettings, 'freeModels'>): string | undefined {
  if (!model?.startsWith(OPENCODE_PREFIX)) return undefined;
  const id = model.slice(OPENCODE_PREFIX.length).split('#')[0];
  return /^[\w.-]+$/.test(id) && (id.endsWith('-free') || settings.freeModels?.includes(id)) ? id : undefined;
}
/** Throws unless `opencode models` lists exactly opencode/<id>. */
export function assertListed(id: string, env: NodeJS.ProcessEnv = process.env) {
  let out: string;
  try { out = execFileSync('opencode', ['models'], { encoding: 'utf8', timeout: 30_000, env }); } catch (e) { throw new Error(`cannot list opencode models: ${String(e).slice(0, 200)}`); }
  if (!out.split('\n').some(l => l.trim() === `${OPENCODE_PREFIX}${id}`)) throw new Error(`opencode does not list the free model ${OPENCODE_PREFIX}${id}`);
}
/** Tokens from opencode's JSON lines: the sum over step_finish events; undefined when none carried a count. */
export function parseTokens(output: string): { input: number; output: number } | undefined {
  let found = false; const t = { input: 0, output: 0 };
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const e = JSON.parse(line), k = e?.type === 'step_finish' ? e.part?.tokens : undefined;
      if (k && Number.isFinite(k.input) && Number.isFinite(k.output)) { t.input += k.input; t.output += k.output; found = true; }
    } catch { /* not JSON: ignored */ }
  }
  return found ? t : undefined;
}
/** One finished free run, appended to the board's own file. tokens undefined: the run gave no count (shown as unknown). */
export interface Receipt { task: string; attempt: number; model: string; tier: 'free'; usd: 0; tokens?: { input: number; output: number }; exit: number | null; at: string }
const FILE = 'opencode-receipts.jsonl';
export const appendReceipt = (dir: string, r: Receipt) => appendFileSync(join(dir, FILE), `${JSON.stringify(r)}\n`);
export function readReceipts(dir: string): Receipt[] {
  const f = join(dir, FILE);
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Receipt) : [];
}
export interface Live { proc: ChildProcess; updated: number; out: string }
/** Starts the headless run in cwd. 'done' resolves with the exit code and the output (the process's own, so nothing is lost). */
export function startOpencode(id: string, variant: string, prompt: string, cwd: string): { live: Live; done: Promise<{ code: number | null; out: string }> } {
  const proc = spawn('opencode', ['run', '-m', `${OPENCODE_PREFIX}${id}#${variant}`, '--format', 'json', '--auto', prompt], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const live: Live = { proc, updated: Date.now(), out: '' };
  const take = (b: Buffer) => { live.updated = Date.now(); if (live.out.length < 8_000_000) live.out += b.toString(); };
  proc.stdout!.on('data', take); proc.stderr!.on('data', take);
  return { live, done: new Promise(res => { proc.on('error', e => res({ code: -1, out: live.out + String(e) })); proc.on('close', code => res({ code, out: live.out })); }) };
}
