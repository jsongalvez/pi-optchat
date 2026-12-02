import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Memory } from '../memory.ts';
import { atomicWrite } from '../store.ts';
import { deduplicate } from './job.ts';
import { readConversation, withNotes, type ImportedEntry } from './sources.ts';

/**
 * Antigravity (agy) conversations waiting to reach a profile's memory. agy's Stop hook (optchat-mem stop-hook, in the skills repo)
 * adds a conversation here when a turn ends; whoever holds the profile drains it: a live Pi at its next turn, or `optchat-mem sync`
 * when no Pi has the profile open. Both use `drainAgyQueue`, so one writer appends and the rules stay in one place.
 */
export interface AgyQueued { id: string; file: string; project?: string; title?: string; queuedAt?: string }
export const agySyncDir = (dir: string) => join(dir, 'runs', 'agy-sync');
const queueFile = (dir: string) => join(agySyncDir(dir), 'queue.json');

export function readAgyQueue(dir: string): AgyQueued[] {
  const file = queueFile(dir);
  if (!existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((x): x is AgyQueued => !!x && typeof x.id === 'string' && typeof x.file === 'string') : [];
  } catch { return []; }
}
function writeAgyQueue(dir: string, items: readonly AgyQueued[]) {
  mkdirSync(agySyncDir(dir), { recursive: true, mode: 0o700 });
  atomicWrite(queueFile(dir), JSON.stringify(items, null, 2) + '\n');
}
/** A conversation queued again replaces its older item, so the newest end of turn is what gets read. */
export function enqueueAgy(dir: string, item: AgyQueued) {
  writeAgyQueue(dir, [...readAgyQueue(dir).filter(x => x.id !== item.id), item]);
}
/** Drops the items in `handled`, except one queued again since (a newer `queuedAt`): its new turns are still to read. */
function removeHandled(dir: string, handled: readonly AgyQueued[]) {
  const seen = new Map(handled.map(x => [x.id, x.queuedAt]));
  writeAgyQueue(dir, readAgyQueue(dir).filter(x => !seen.has(x.id) || x.queuedAt !== seen.get(x.id)));
}

export interface Drained { conversations: number; added: number; failed: number }
/**
 * Appends the queued conversations' new messages to `memory`, with a note ahead of a conversation the memory doesn't hold yet,
 * and removes their items once those writes are saved. Call only as the profile's writer (holding its lock). Summaries are left
 * to the memory's own builder: an item is done once its messages are in the log, whether or not their summaries succeed.
 * A conversation that fails to read stays queued for the next drain; one whose file is gone is dropped.
 */
export async function drainAgyQueue(dir: string, memory: Memory, warn: (text: string) => void = () => {}): Promise<Drained> {
  const snapshot = readAgyQueue(dir);
  if (!snapshot.length) return { conversations: 0, added: 0, failed: 0 };
  const existing = memory.entries(), handled: AgyQueued[] = [], incoming: ImportedEntry[] = [];
  const held = new Set(existing.filter(e => e.origin?.source === 'agy').map(e => e.origin?.conversation));
  for (const item of snapshot) {
    try {
      if (!existsSync(item.file)) { handled.push(item); continue; }
      const { entries } = await readConversation({ source: 'agy', id: item.id, file: item.file, title: item.title || item.id,
        project: item.project || '', date: item.queuedAt || statSync(item.file).mtime.toISOString(), size: statSync(item.file).size });
      const { added } = deduplicate([...existing, ...incoming], entries);
      if (added.length) incoming.push(...(held.has(item.id) ? added : withNotes(added)));
      held.add(item.id); handled.push(item);
    } catch (error) { warn(`agy conversation ${item.id.slice(0, 8)} not read: ${error instanceof Error ? error.message : String(error)}`); }
  }
  // Reading awaited: anything appended meanwhile (another drain) is checked again, so no message lands twice.
  const logged = new Set(memory.root.map(m => m.receipt).filter(Boolean));
  const fresh = incoming.filter(e => !logged.has(e.receipt));
  for (const e of fresh) memory.append(e.kind, e.text, e.date, e.receipt, e.origin);
  await memory.saved();
  removeHandled(dir, handled);
  return { conversations: handled.length, added: fresh.length, failed: snapshot.length - handled.length };
}
