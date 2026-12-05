import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import type { RunInfo } from './run-record.ts';
import { ownerGate, type OwnerMessage } from './owner-hold.ts';

// The Pathfinder skill's step-3 gate, held in code: a field-map stage (a scout brief naming the run file and field-map, or the lead
// writing the run file's Fields section) needs the CURRENT shapes confirmed, and the stage gets the pinned field-map procedure once
// per model call, derived from state, so compaction and resume neither lose nor repeat it. Everything else passes untouched:
// blind jobs, briefs that name no run file, the independent check itself. Owner-approved plan: tries/swarm-board-2026-12-05/skills-verdict.md.

/** The procedure a field-map stage gets, pinned at dispatch (or at the lead's confirmation) by its text and hash. */
export interface Pack { name: string; source: string; sha: string; text: string }
export interface GateDeps {
  /** A finished or running subagent's record, for an independent-check confirmation. */
  run: (id: string) => RunInfo | undefined;
  /** Whether the user said this (a user message in the profile's memory holds it), for an owner confirmation. */
  userSaid: (quote: string) => boolean;
  /** The owner's own messages in order, for his holds (owner-hold.ts). */
  owner?: () => OwnerMessage[];
}
export const PACK_SKILL = 'field-map';
const RUN_FILE = /(?:~\/|\/|\.{1,2}\/)?[\w.~/-]*pathfinder\.md\b/g;
const CONFIRMED = /^[\s>*_`-]*shape confirmed[*_`]*\s*:\s*(.*)$/i;
const heading = (line: string) => /^#{1,6}\s+(.*\S)\s*$/.exec(line)?.[1].toLowerCase();
const isFields = (title: string) => (title.includes('field') || title.includes('analog')) && !title.includes('first principle');
/** Text compared across briefs and run files: no markdown marks, list markers or spacing differences. */
export const normal = (text: string) => text.replace(/^\s*(?:[-+*]|\d+[.)])\s+/gm, '').replace(/[*_`>#|]/g, ' ').replace(/\s+/g, ' ').trim();
export const shapesHash = (lines: string[]) => createHash('sha256').update(lines.map(normal).join('\n')).digest('hex').slice(0, 8);

export interface RunFile {
  /** The Shapes section's non-empty lines above the confirmation line: what the confirmation vouches for. */
  shapes: string[]; confirmation?: string; fields: boolean; firstPrinciple: boolean;
}
export function parseRunFile(text: string): RunFile {
  const lines = text.split('\n');
  let section = '', shapes: string[] = [], confirmation: string | undefined, fields = false, firstPrinciple = false;
  for (const line of lines) {
    const title = heading(line);
    if (title !== undefined && /^#{1,2}\s/.test(line)) {
      section = title.includes('first principle') ? 'first' : isFields(title) ? 'fields' : title.includes('shape') || title.includes('reading') ? 'shapes' : 'other';
      if (section === 'fields') fields = true;
      if (section === 'first') firstPrinciple = true;
      continue;
    }
    if (section !== 'shapes' || confirmation !== undefined) continue;
    const confirmed = CONFIRMED.exec(line);
    if (confirmed) confirmation = confirmed[1].trim();
    else if (line.trim()) shapes.push(line);
  }
  return { shapes, confirmation, fields, firstPrinciple };
}

/** Why the run file's current shapes are not confirmed, or undefined when they are. */
export function unconfirmed(file: RunFile, deps: GateDeps): string | undefined {
  const hash = shapesHash(file.shapes);
  const how = `Run the independent check first (a fresh helper given only the verbatim complaint and the Shapes lines, pasted whole), then write "Shape confirmed: check <its id>" right under the shapes; or, when the user confirmed them, "Shape confirmed: owner \"<his words>\"" there and add the shapes hash this check names. Notes go below that line.`;
  if (!file.shapes.length) return `The run file has no shapes yet. ${how}`;
  if (file.confirmation === undefined) return `The shapes are not confirmed. ${how}`;
  const check = /^check\s+([a-zA-Z0-9-]+)\b/i.exec(file.confirmation), owner = /^owner\s+"([^"]+)"(?:\s+shapes\s+([0-9a-f]{8})\b)?/i.exec(file.confirmation);
  if (check) {
    const run = deps.run(check[1]);
    if (!run) return `No subagent ${check[1]} exists. ${how}`;
    if (run.state !== 'completed' || !run.report?.trim()) return `The check ${run.id} has not finished with a verdict. Wait for its report.`;
    if (/pathfinder\.md/.test(run.task)) return `The check ${run.id} was given the run file, so it was not independent. ${how}`;
    const task = normal(run.task), missing = file.shapes.find(line => normal(line) && !task.includes(normal(line)));
    if (missing) return `The shapes changed since check ${run.id} saw them (it was not given: "${normal(missing).slice(0, 120)}"), so its verdict is stale. ${how}`;
    return undefined;
  }
  if (owner) {
    if (!deps.userSaid(owner[1])) return `The user never said "${owner[1]}". ${how}`;
    if (!owner[2]) return `Add the hash of the shapes the user confirmed: "Shape confirmed: owner \"${owner[1]}\" shapes ${hash}".`;
    if (owner[2] !== hash) return `The shapes changed since the user confirmed them (shapes ${owner[2]}, now ${hash}). ${how}`;
    return undefined;
  }
  return `"Shape confirmed: ${file.confirmation}" names neither a check nor the user. ${how}`;
}

const expand = (path: string, cwd: string) => resolve(cwd, path.replace(/^~(?=\/)/, homedir()));
/** The run file a brief dispatches a field-map stage on: the skill's helper briefs give the run file's path and the step's skill. */
export function fieldMapRunFile(task: string, cwd: string): string | undefined {
  if (!/\bfield-map\b/i.test(task)) return undefined;
  const path = task.match(RUN_FILE)?.[0];
  return path === undefined ? undefined : expand(path, cwd);
}
/** The procedure for a stage: the pinned pack, undefined when it can't be found, or 'off' when the Pinned stage skills setting is off. */
export type PackChoice = Pack | undefined | 'off';
/** Why a spawn task may not start (undefined: it may). Blind tasks and tasks that name no run file and field-map pass unchanged. */
export function dispatchRefusal(task: string, cwd: string, blind: boolean, deps: GateDeps, pack: PackChoice) {
  if (blind) return undefined;
  const path = fieldMapRunFile(task, cwd);
  if (path === undefined) return undefined;
  if (!existsSync(path)) return `Refused: this brief dispatches field-map on ${path}, which does not exist.`;
  const reason = unconfirmed(parseRunFile(readFileSync(path, 'utf8')), deps);
  if (reason) return `Refused: this brief dispatches field-map on ${path} before its shapes are confirmed. ${reason}`;
  if (!pack) return `Refused: the ${PACK_SKILL} procedure is not loaded in this Pi, so the scout could not be given it.`;
  return undefined;
}

export function resolvePack(skills: readonly { name: string; filePath: string }[]): Pack | undefined {
  const skill = skills.find(s => s.name === PACK_SKILL);
  if (!skill) return undefined;
  try {
    const text = readFileSync(skill.filePath, 'utf8');
    return { name: PACK_SKILL, source: skill.filePath, sha: createHash('sha256').update(text).digest('hex').slice(0, 12), text };
  } catch { return undefined; }
}
export const PACK_MARK = '[OptChat pinned procedure';
const packText = (pack: Pack) => `${PACK_MARK}: ${pack.name}, ${pack.source} @ ${pack.sha}. Follow it for this stage; it is the copy pinned when the stage started.]\n\n${pack.text}`;
/** The pack as one user message ahead of the conversation: added to each model call, never stored, so it is there exactly once. */
export function withPack(messages: AgentMessage[], pack: Pack | undefined): AgentMessage[] {
  if (!pack) return messages;
  const at = messages.findIndex(m => m.role !== 'system');
  const message = { role: 'user', content: [{ type: 'text', text: packText(pack) }], timestamp: 0 } as AgentMessage;
  return at < 0 ? [...messages, message] : [...messages.slice(0, at), message, ...messages.slice(at)];
}

/** The file content a write or edit call would leave, for a run file; undefined for any other call. */
function written(toolName: string, input: Record<string, unknown>, cwd: string): { path: string; before: string; text: string } | undefined {
  if ((toolName !== 'write' && toolName !== 'edit') || typeof input.path !== 'string') return undefined;
  const path = expand(input.path, cwd);
  if (basename(path) !== 'pathfinder.md') return undefined;
  let before = '';
  try { before = readFileSync(path, 'utf8'); } catch { if (toolName === 'edit') return undefined; } // Edit fails on its own.
  if (toolName === 'write') return typeof input.content === 'string' ? { path, before, text: input.content } : undefined;
  let text = before;
  const edits = Array.isArray(input.edits) ? input.edits as { oldText?: unknown; newText?: unknown }[] : [{ oldText: input.oldText, newText: input.newText }];
  for (const e of edits) if (typeof e.oldText === 'string' && typeof e.newText === 'string') text = text.replace(e.oldText, () => e.newText as string);
  return { path, before, text };
}
const STATE = 'optchat-pathfinder';
type Entry = { type: string; customType?: string; data?: unknown };
/**
 * The lead's side: a write or edit that starts the run file's Fields section (one it did not have) while the current shapes are unconfirmed is refused.
 * An allowed write records the run file (and, once its shapes are confirmed, the pack pinned then) in the session, so a resumed
 * session still knows it. `pack` resolves the procedure from the loaded skills.
 */
export function leadToolCall(toolName: string, input: Record<string, unknown>, cwd: string, deps: GateDeps, entries: readonly Entry[],
  pack: () => PackChoice, append: (customType: string, data: unknown) => void) {
  const after = written(toolName, input, cwd);
  if (!after) return undefined;
  // Starting a new run file starts the Pathfinder stage itself: not while the owner holds it ("formulate first, don't start the pathfind").
  const held = !existsSync(after.path) && deps.owner ? ownerGate(deps.owner(), ['scout']).refusal : undefined;
  if (held) return { block: true, reason: `${held} (This write starts the Pathfinder run file ${after.path}.)` };
  const file = parseRunFile(after.text), reason = unconfirmed(file, deps);
  if (file.fields && !parseRunFile(after.before).fields && reason) return { block: true, reason: `Refused: this write starts the Fields (field-map) stage of ${after.path} before its shapes are confirmed. ${reason}` };
  const last = leadState(entries);
  const pinned = !reason ? (last?.path === after.path && last.pack ? last.pack : pack()) : undefined;
  if (pinned === 'off') { if (last?.path !== after.path) append(STATE, { path: after.path }); return undefined; }
  if (!reason && !pinned) return { block: true, reason: `Refused: the shapes are confirmed but the ${PACK_SKILL} procedure is not loaded in this Pi, so the next stage could not be given it.` };
  if (last?.path !== after.path || (pinned && !last.pack)) append(STATE, { path: after.path, ...(pinned ? { pack: pinned } : {}) });
  return undefined;
}

// The same gate for shell writes (bash, and background's command), in two layers, because a shell command's effect can't be read
// from its text: (1) before it runs, a command whose text holds a Fields heading and names an unconfirmed run file (or the one this
// session already works on) is refused; (2) after a bash command, each such run file that newly has a Fields section on unconfirmed
// shapes is put back as it was and the result is marked refused. Gap: a run file the command reaches by a path it does not spell out
// (built in a variable, found by a glob) and that this session has not touched before is not checked; background is checked before only.
const SHELL_FIELDS = /#{1,2}[ \t]*[^\n#]*?(?:field|analog)/i, SHELL_TOOLS = new Set(['bash', 'background']);
type Snapshot = { path: string; before: string | undefined; deps: GateDeps };
/** Run files a shell command may write: each spelled-out pathfinder.md, read from the cwd and from each `cd` in it, and this session's run file. */
function shellRunFiles(command: string, cwd: string, entries: readonly Entry[]) {
  const dirs = [cwd, ...[...command.matchAll(/\bcd\s+["']?([^\s;&|"')]+)/g)].map(m => expand(m[1], cwd))];
  const paths = new Set([...command.matchAll(RUN_FILE)].flatMap(m => /^(?:~\/|\/)/.test(m[0]) ? [expand(m[0], cwd)] : dirs.map(d => expand(m[0], d))));
  const state = leadState(entries)?.path;
  if (state) paths.add(state);
  return [...paths];
}
const read = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return undefined; } };
export class ShellGate {
  private pending = new Map<string, Snapshot[]>();
  /** tool_call: refuse a shell command that visibly starts an unconfirmed Fields section; remember the run files it may write. */
  call(toolCallId: string, toolName: string, input: Record<string, unknown>, cwd: string, deps: GateDeps, entries: readonly Entry[]) {
    if (!SHELL_TOOLS.has(toolName) || typeof input.command !== 'string') return undefined;
    const command = input.command, at = typeof input.cwd === 'string' ? expand(input.cwd, cwd) : cwd;
    const open = shellRunFiles(command, at, entries).map(path => ({ path, before: read(path), deps })).filter(s => !parseRunFile(s.before ?? '').fields);
    if (SHELL_FIELDS.test(command) && !/shape confirmed/i.test(command)) for (const s of open) {
      const reason = s.before === undefined ? undefined : unconfirmed(parseRunFile(s.before), deps);
      if (reason) return { block: true, reason: `Refused: this command writes a Fields heading while ${s.path} has no Fields section and its shapes are not confirmed. Record the confirmation first, in its own step. ${reason}` };
    }
    if (toolName === 'bash' && open.length) this.pending.set(toolCallId, open);
    return undefined;
  }
  /** tool_result: a run file the command left with a new Fields section on unconfirmed shapes is put back, and the result says so. */
  result(toolCallId: string, content: readonly (TextContent | ImageContent)[]) {
    const open = this.pending.get(toolCallId);
    this.pending.delete(toolCallId);
    const undone = (open ?? []).flatMap(s => {
      const now = read(s.path), file = parseRunFile(now ?? '');
      const reason = file.fields ? unconfirmed(file, s.deps) : undefined;
      if (!reason) return [];
      if (s.before === undefined) rmSync(s.path, { force: true }); else writeFileSync(s.path, s.before);
      return [`Refused: this command started the Fields (field-map) stage of ${s.path} before its shapes were confirmed, so the file was put back as it was before the command. ${reason}`];
    });
    return undone.length ? { content: [...content, { type: 'text' as const, text: undone.join('\n') }], isError: true } : undefined;
  }
}
function leadState(entries: readonly Entry[]): { path: string; pack?: Pack } | undefined {
  const last = entries.findLast(e => e.type === 'custom' && e.customType === STATE)?.data as { path?: unknown; pack?: Pack } | undefined;
  return typeof last?.path === 'string' ? { path: last.path, pack: last.pack } : undefined;
}
/** The pack the lead's next model call gets: its run file's pinned pack while the shapes stay confirmed and step 5 has not begun. */
export function leadPack(entries: readonly Entry[], deps: GateDeps): Pack | undefined {
  const state = leadState(entries);
  if (!state?.pack) return undefined;
  let file: RunFile;
  try { file = parseRunFile(readFileSync(state.path, 'utf8')); } catch { return undefined; }
  return !file.firstPrinciple && !unconfirmed(file, deps) ? state.pack : undefined;
}
