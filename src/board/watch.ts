/** 'Enter to Watch': a read-only view of one run's work, beside the Alt+S board in a Rex pane when Rex is present (an app
 * client attached to this Pi's own Rex session), else inside the board. Nothing here starts, moves, resumes or messages an
 * agent: Pi lines come from the in-memory transcript the owner process already holds (Children.transcript in index.ts — never
 * the writable attach path), free opencode lines from the per-run log under the profile (opencode-runs/<run>.log, written as
 * output arrives), and the Rex pane runs scripts/swarm-watch.ts, which only reads those same files. Displayed content has
 * terminal control sequences stripped, and JSON event lines are decoded to text/tool lines, never dumped raw. */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLogPath } from './opencode.ts';
import type { TaskRow } from './status.ts';

/** Displayed work never carries terminal controls: strip CSI/OSC escapes and C0 controls (newlines and tabs stay). */
export const stripAnsi = (text: string) => text
  .replace(/\x1b\[[0-9;:]*[A-Za-z]/g, '')
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
  .replace(/\x1b[@-Z\\-_]/g, '')
  .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');

const textLines = (text: string) => stripAnsi(text).split('\n');

/** One line of a free opencode run's log, decoded: a JSON event's text part is its text, a tool part is a tool line (with the
 * tool's own output when the event carries it), step events say nothing, and a line that is not (complete) JSON is shown as
 * the plain line it is — except a partial JSON line, which is skipped rather than dumped half-parsed. */
export function decodeOpencodeLine(line: string): string[] {
  const t = line.trim();
  if (!t) return [];
  if (!t.startsWith('{')) return textLines(line.replace(/\r$/, ''));
  let e: unknown;
  try { e = JSON.parse(t); } catch { return []; }
  if (!e || typeof e !== 'object') return [];
  const ev = e as { part?: { text?: unknown; tool?: unknown; state?: { output?: unknown; status?: unknown } }; error?: { data?: { message?: unknown }; message?: unknown } };
  if (typeof ev.part?.text === 'string') return textLines(ev.part.text).filter((l, i, all) => l || i < all.length - 1);
  if (typeof ev.part?.tool === 'string') {
    const out: string[] = [`› ${ev.part.tool}`];
    if (typeof ev.part.state?.output === 'string') out.push(...textLines(ev.part.state.output).filter((l, i, all) => l || i < all.length - 1));
    return out;
  }
  const message = ev.error?.data?.message ?? ev.error?.message;
  return typeof message === 'string' && message ? [`error: ${stripAnsi(message).split('\n')[0]}`] : [];
}

/** A whole run log decoded line by line (an in-board watch re-reads the file each redraw). */
export const decodeOpencodeOutput = (raw: string): string[] => raw.split('\n').flatMap(decodeOpencodeLine);

/** The structural least a Pi message needs to be shown: text parts, tool calls, tool results, typed commands. */
export interface MessageLike {
  role?: string; content?: unknown; toolName?: string; isError?: boolean; display?: boolean;
  command?: unknown; output?: unknown;
}
type Part = { type?: string; text?: unknown; name?: unknown; arguments?: unknown };
const partText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(p => {
    const part = p as Part;
    return part?.type === 'text' && typeof part.text === 'string' ? part.text : part?.type === 'image' ? '[image]' : '';
  }).join('');
};
const prefixed = (text: string, mark: string) => stripAnsi(text).split('\n').map((l, i) => i ? l : `${mark}${l}`);

/** Decodes Pi messages one by one, keeping only the state the watch needs across a stream: the first user message is the
 * brief the run was started with (the watch header names the run; details show the goal), later user messages are guidance
 * and keep their words. Assistant text shows, tool calls show as one line each (a command or path when the call carries
 * one), thinking never shows, and tool results show their output. */
export class PiWatchDecoder {
  private briefSeen = false;
  push(message: MessageLike): string[] {
    const role = message.role ?? '';
    if (role === 'user') {
      if (!this.briefSeen) { this.briefSeen = true; return []; }
      const t = partText(message.content);
      return t ? prefixed(t, '› ') : [];
    }
    if (role === 'assistant') {
      const out: string[] = [];
      const parts: Part[] = Array.isArray(message.content) ? message.content as Part[] : [];
      for (const part of parts) {
        if (part?.type === 'text' && typeof part.text === 'string') out.push(...textLines(part.text));
        else if (part?.type === 'toolCall' && typeof part.name === 'string') {
          const args = part.arguments && typeof part.arguments === 'object' ? part.arguments as Record<string, unknown> : {};
          const hint = typeof args.command === 'string' ? `: ${args.command.split('\n')[0]}` : typeof args.path === 'string' ? ` ${args.path}` : '';
          out.push(`› ${stripAnsi(part.name)}${stripAnsi(hint)}`);
        }
      }
      return out;
    }
    if (role === 'toolResult') {
      const t = partText(message.content);
      if (!t) return [];
      const lines = textLines(t);
      if (message.isError && lines.length) lines[0] = `error: ${lines[0]}`;
      return lines;
    }
    if (role === 'bashExecution') {
      const out: string[] = [];
      if (typeof message.command === 'string') out.push(`! ${stripAnsi(message.command.split('\n')[0])}`);
      if (typeof message.output === 'string') out.push(...textLines(message.output));
      return out;
    }
    if (role === 'custom' && message.display !== false) {
      const t = partText(message.content);
      return t ? prefixed(t, '› ') : [];
    }
    return [];
  }
}
export const decodePiMessages = (messages: readonly MessageLike[]): string[] => {
  const decoder = new PiWatchDecoder();
  return messages.flatMap(m => decoder.push(m));
};

export interface WatchInput {
  task: TaskRow;
  /** The pinned run to show (the attempt selected when Enter was pressed), not the task's current one. */
  run: string | undefined;
  /** The board directory (profile/swarm): where the free runs' logs live. */
  boardDir: string;
  /** A Pi run's messages (live streaming included), from the owner's own Children; undefined for free runs and unknown runs. */
  piMessages?: readonly MessageLike[];
  /** Whether the pinned run is live in this process; undefined when the caller does not know. */
  live?: boolean;
  /** The pinned Pi run's board role (worker, reviewer, orchestrator), when known. */
  role?: string;
}
const roleOf = (run: string) => run.startsWith('oc-review-') ? 'reviewer' : run.startsWith('oc-') ? 'worker · free opencode' : undefined;
const MAX_LINES = 2000;

/** The watch view's lines for one pinned run: a header naming the run and its role, then its work as it arrived — Pi
 * assistant text, tool lines and results, or a free run's decoded log — frozen at the end with what the board recorded when
 * there is no transcript to show. A source that is gone while the board still says running is said to be disconnected. */
export function watchLinesForRun(o: WatchInput): string[] {
  const { task, run } = o;
  const role = o.role ?? (run ? roleOf(run) : undefined);
  const header = `Watch ${task.title}${run ? ` · ${run}` : ''}${role ? ` · ${role}` : ''}${o.live ? ' · live' : ''}`;
  if (!run) return [header, '', 'Not started — this row has no run to watch yet.'];
  let lines: string[];
  if (run.startsWith('oc-')) {
    const file = runLogPath(o.boardDir, run);
    const decoded = existsSync(file) ? decodeOpencodeOutput(readFileSync(file, 'utf8')) : [];
    lines = decoded.length ? decoded : [...task.report ? [`Latest: ${stripAnsi(task.report)}`] : [], 'No transcript recorded for this run.'];
  } else {
    const decoded = o.piMessages ? decodePiMessages(o.piMessages) : [];
    lines = decoded.length ? decoded : [...task.report ? [`Latest: ${stripAnsi(task.report)}`] : [], 'No transcript recorded for this run.'];
  }
  const body = [header, '', ...lines.slice(-MAX_LINES)];
  const disconnected = o.live === false && run === task.run && (task.attemptState === 'running' || task.attemptState === 'silent');
  if (disconnected) body.push('', 'disconnected — this run is no longer live here; showing what was recorded.');
  return body;
}

/** Runs `rex args` and returns its stdout; throws when rex is absent or refuses. Injectable so the pane plan is testable. */
export type RexExec = (args: string[]) => string;
export const rexExec: RexExec = args => execFileSync('rex', args, { encoding: 'utf8', timeout: 10_000 });
const jsonObject = (text: string): Record<string, unknown> | undefined => {
  try { const v = JSON.parse(text); return v && typeof v === 'object' ? v as Record<string, unknown> : undefined; } catch { return undefined; }
};
const stringList = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/** This Pi's own Rex block and session, from `rex whoami --json`; undefined when rex is absent or does not say. */
export function rexWhere(exec: RexExec = rexExec): { block: string; session: string } | undefined {
  try {
    const who = jsonObject(exec(['whoami', '--json']));
    const block = who?.block_id, session = who?.session_id;
    return typeof block === 'string' && block && typeof session === 'string' && session ? { block, session } : undefined;
  } catch { return undefined; }
}

/** Whether an app client (a person, not a CLI probe like this one) is attached to the session: a pane nobody can see is
 * not opened. `rex client ls --json` lists each client's sessions; only a connected app client in ours counts. */
export function rexSessionWatched(exec: RexExec, session: string): boolean {
  try {
    const listed = jsonObject(exec(['client', 'ls', '--json']));
    const clients = Array.isArray(listed?.clients) ? listed.clients : [];
    return clients.some(c => {
      const client = c as { info?: { kind?: unknown }; session_ids?: unknown; connection_state?: unknown };
      return client?.info?.kind === 'app' && client.connection_state !== 'disconnected' && stringList(client.session_ids).includes(session);
    });
  } catch { return false; }
}

/** The split that puts the read-only follower beside the board: anchored on this Pi's own block, never stealing focus
 * (`--focus=false` keeps the board's keys), shell-less, labelled, kept open so a finished run's end stays readable. Right of
 * the board when it has the width, below when a side-by-side split would make it unreadable. */
export function rexSplitArgs(block: string, label: string, command: string[], width: number, cwd?: string): string[] {
  return ['split', '-b', block, `--split=${width >= 100 ? 'right' : 'below'}`, '--focus=false', '--shell=none', '--keep-open',
    '--label', label, ...(cwd ? ['--cwd', cwd] : []), '--', ...command];
}

/** The follower command for the pane: scripts/swarm-watch.ts run the way scripts/swarm-board-tab.sh runs the status tab,
 * in the package root so `tsx` resolves as it does there. */
export function watchFollowerCommand(profileDirectory: string, run: string): { command: string[]; cwd: string } {
  const script = fileURLToPath(new URL('../../scripts/swarm-watch.ts', import.meta.url));
  return { cwd: dirname(dirname(script)), command: [process.execPath, '--import', 'tsx', script, '--profile', profileDirectory, '--run', run] };
}

/** Opens the watch pane in Rex when — and only when — rex answers whoami with this Pi's block, a person is attached to this
 * session, and the split succeeds; false says the caller should use the in-board fallback. It never touches the newest
 * session or another block, and the pane's command only reads files. */
export function openRexWatch(o: { profileDirectory: string; run: string; label: string; width: number; exec?: RexExec }): boolean {
  const exec = o.exec ?? rexExec;
  const where = rexWhere(exec);
  if (!where || !rexSessionWatched(exec, where.session)) return false;
  const { command, cwd } = watchFollowerCommand(o.profileDirectory, o.run);
  try { exec(rexSplitArgs(where.block, o.label, command, o.width, cwd)); return true; } catch { return false; }
}
