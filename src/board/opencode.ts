/** Free opencode workers and reviewers: a board task whose worker (or reviewer) model is opencode/<id> runs as a headless
 * `opencode run` in the task's clone. Only an exact free model (id ends -free, or listed in settings.freeModels) is allowed, and
 * only if `opencode models` lists it exactly; anything else fails closed (never a paid model, never a substitute). The worker
 * commits in its clone; the board, not the worker, submits that commit when the process exits 0. A reviewer changes nothing: the
 * board parses the verdict JSON on its last line and records it as the Pi reviewer's board_review call would. Tokens come from
 * opencode's own step_finish events; with none, no receipt is invented. Free runs are recorded at $0, tier 'free', and every run's
 * stdout goes to the same per-run log (appendRunLog). */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
/** A headless reviewer's verdict: the JSON line the board asks it to end with, recorded exactly as a board_review call. */
export interface ReviewVerdict { verdict: 'pass' | 'send_back'; reason: string }
const verdictOf = (value: unknown): ReviewVerdict | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  return (v.verdict === 'pass' || v.verdict === 'send_back') && typeof v.reason === 'string' && v.reason.trim()
    ? { verdict: v.verdict, reason: v.reason.trim().slice(0, 8000) } : undefined;
};
/** The last parseable verdict in a free reviewer's output: the board looks on the last line, whether the run printed plain text or
 * opencode's JSON events (whose text parts are joined in order first). Undefined when there is none (garbage, a verdict spelled
 * with another word, or a verdict with no reason): the caller then treats the run as ended without a verdict. */
export function parseReviewVerdict(output: string): ReviewVerdict | undefined {
  const texts: string[] = [];
  for (const line of output.split('\n')) {
    if (!line.trimStart().startsWith('{')) continue;
    try { const text = (JSON.parse(line) as { part?: { text?: unknown } })?.part?.text; if (typeof text === 'string') texts.push(text); } catch { /* not JSON: not an opencode event */ }
  }
  const fromText = (s: string): ReviewVerdict | undefined => {
    const lines = s.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim().replace(/^```(?:json)?\s*/i, '');
      if (!line) continue;
      try { const v = verdictOf(JSON.parse(line)); if (v) return v; } catch { /* not a bare JSON line: try the object inside it */ }
      let embedded: ReviewVerdict | undefined;
      for (const m of line.matchAll(/\{"verdict"[^{}]*\}/g)) { try { embedded = verdictOf(JSON.parse(m[0])) ?? embedded; } catch { /* keep scanning */ } }
      if (embedded) return embedded;
    }
    return undefined;
  };
  return fromText(texts.join('')) ?? fromText(output);
}
/** Whether a free run's output (or its exit 429) says the free tier is unavailable: rate-limited runs fall back as the caller decides. */
const FREE_LIMIT = /FreeUsageLimitError|rate[\s-]?limit|too many requests|free[^\n]{0,24}limit|limit[^\n]{0,24}free|quota exceeded|(?:http|status|error)[^\n]{0,24}\b429\b|\b429\b[^\n]{0,24}(?:rate|limit|too many)/i;
const NON_ERROR_EVENTS = new Set(['text', 'reasoning', 'tool_use', 'tool_result', 'step_start', 'step_finish']);
export function freeLimitHit(output: string, code: number | null): boolean {
  if (code === 429) return true;
  for (const line of output.split('\n')) {
    let value: unknown;
    try { value = JSON.parse(line); }
    catch { if (code !== 0 && FREE_LIMIT.test(line)) return true; continue; }
    if (value === null || typeof value !== 'object') continue;
    const event = value as { type?: string; error?: unknown };
    if (event.type && NON_ERROR_EVENTS.has(event.type)) continue;
    const error = event.error;
    if (event.type !== 'error' && typeof error !== 'string' && !(error && typeof error === 'object')) continue;
    const payload = JSON.stringify(error ?? event);
    if (FREE_LIMIT.test(payload) || /"(?:code|statusCode)"\s*:\s*(?:429\s*[,}]|"429")/i.test(payload)) return true;
  }
  return false;
}
/** How long before the board probes the free tier again after a 429, at most: retryAfterMs is honored, but never waited out whole. */
export const FREE_LIMIT_PROBE_MAX_MS = 600_000;
/** The server's retry delay in a 429's output (retryAfterMs, or a retry-after in seconds/minutes), in ms; undefined when it gave none. */
export function parseRetryAfterMs(output: string): number | undefined {
  const ms = output.match(/retryAfterMs["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i) ?? output.match(/retry[-\s_]?after[-\s_]?ms["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i);
  if (ms) return Number(ms[1]);
  const secs = output.match(/retryAfterSeconds["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i);
  if (secs) return Number(secs[1]) * 1000;
  const text = output.match(/retry[-\s]?after\s+(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m)\b/i);
  if (!text) return undefined;
  const n = Number(text[1]), unit = text[2].toLowerCase();
  return unit === 'm' || unit.startsWith('min') ? n * 60_000 : unit === 's' || unit.startsWith('sec') ? n * 1000 : n;
}
/** Wait before probing again after a free-limit 429: the server's retryAfterMs capped at FREE_LIMIT_PROBE_MAX_MS, else 1m doubling to that cap. */
export function freeLimitBackoffMs(output: string, consecutive = 0): number {
  const retry = parseRetryAfterMs(output);
  if (retry !== undefined && Number.isFinite(retry)) return Math.min(Math.max(retry, 0), FREE_LIMIT_PROBE_MAX_MS);
  return Math.min(60_000 * 2 ** Math.min(Math.max(consecutive, 0), 4), FREE_LIMIT_PROBE_MAX_MS);
}
/** The per-run stdout log shared by free workers and reviewers: <boardDir>/opencode-runs/<run>.log (run names are sanitized). */
export const runLogPath = (boardDir: string, run: string) => join(boardDir, 'opencode-runs', `${run.replace(/[^\w.-]+/g, '_')}.log`);
export function appendRunLog(boardDir: string, run: string, out: string): string {
  const file = runLogPath(boardDir, run);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, out && !out.endsWith('\n') ? `${out}\n` : out);
  return file;
}
/** Appends one arriving chunk to the run's log exactly as it arrived (no newline is invented mid-line), so a live watch
 * can follow the file while the run is still going and the finished log holds the whole output. */
export function appendRunChunk(boardDir: string, run: string, chunk: string): string {
  const file = runLogPath(boardDir, run);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, chunk);
  return file;
}
/** One finished free run, appended to the board's own file. tokens undefined: the run gave no count (shown as unknown). */
export interface Receipt { task: string; attempt: number; model: string; tier: 'free'; usd: 0; tokens?: { input: number; output: number }; exit: number | null; at: string }
const FILE = 'opencode-receipts.jsonl';
export const appendReceipt = (dir: string, r: Receipt) => appendFileSync(join(dir, FILE), `${JSON.stringify(r)}\n`);
export function readReceipts(dir: string): Receipt[] {
  const f = join(dir, FILE);
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Receipt) : [];
}
export interface Live {
  proc: ChildProcess; updated: number; out: string;
  /** Stdout JSON events seen (opencode --format json lines with a type): the headless run's progress signal, with the newest one's kind and time. */
  events?: number; lastEvent?: string; lastEventAt?: number; startedAt?: number;
}
/** Whether the headless process itself is still running (not exited, not signalled). */
export const opencodeAlive = (live: Live) => live.proc.exitCode === null && live.proc.signalCode === null;
/** Kills the run's whole process group (started detached, so the group is its own): SIGTERM to the group, SIGKILL after a grace if any of it survives. */
export function killOpencodeProcessGroup(live: Live, graceMs = 2_000) {
  const proc = live.proc, pid = proc.pid;
  const group = (signal: NodeJS.Signals) => {
    if (pid) { try { process.kill(-pid, signal); return; } catch { /* no such group (or no group support): the leader alone */ } }
    try { proc.kill(signal); } catch { /* already gone */ }
  };
  group('SIGTERM');
  if (graceMs > 0) { const t = setTimeout(() => group('SIGKILL'), graceMs); t.unref(); }
}
/** Starts the headless run in cwd, detached as its own process group so a cancel can kill the group, not just the leader. 'done' resolves with the exit code and the output (the process's own, so nothing is lost). */
export function startOpencode(id: string, variant: string, prompt: string, cwd: string, onData?: (chunk: string) => void): { live: Live; done: Promise<{ code: number | null; out: string }> } {
  const proc = spawn('opencode', ['run', '-m', `${OPENCODE_PREFIX}${id}#${variant}`, '--format', 'json', '--auto', prompt], { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const live: Live = { proc, updated: Date.now(), out: '', events: 0, lastEventAt: 0, startedAt: Date.now() };
  let buf = '';
  const scan = (text: string) => {
    buf += text;
    let at: number;
    while ((at = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, at); buf = buf.slice(at + 1);
      if (!line.trimStart().startsWith('{')) continue;
      try { const e = JSON.parse(line) as { type?: unknown }; if (e && typeof e === 'object' && typeof e.type === 'string') { live.events = (live.events ?? 0) + 1; live.lastEvent = e.type; live.lastEventAt = Date.now(); } } catch { /* not a JSON event line */ }
    }
  };
  const take = (b: Buffer, stdout: boolean) => {
    live.updated = Date.now();
    const chunk = b.toString();
    if (stdout) scan(chunk);
    if (live.out.length < 8_000_000) live.out += chunk;
    try { onData?.(chunk); } catch { /* a logging failure never costs the run */ }
  };
  proc.stdout!.on('data', b => take(b, true)); proc.stderr!.on('data', b => take(b, false));
  return { live, done: new Promise(res => { proc.on('error', e => res({ code: -1, out: live.out + String(e) })); proc.on('close', code => res({ code, out: live.out })); }) };
}
