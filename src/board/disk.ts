/** Low disk: don't stop, clean the board's own junk first and say what was freed; stop only if still under the floor.
 * The junk is what the board itself made and no longer needs: worker clones of tasks already landed or cancelled, and
 * integration scratch dirs (land-*) left by a crashed landing. Never a live attempt's clone, never anything else. */
import { appendFileSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { BoardState } from './types.ts';

/** The few file operations cleanup needs, so a test can fake them. */
export interface Fs { exists(path: string): boolean; list(dir: string): string[]; bytes(path: string): number; remove(path: string): void }
const du = (path: string): number => { try { const s = statSync(path); return s.isDirectory() ? readdirSync(path).reduce((n, f) => n + du(join(path, f)), 0) : s.size; } catch { return 0; } };
export const realFs: Fs = { exists: existsSync, list: dir => existsSync(dir) ? readdirSync(dir) : [], bytes: du, remove: p => rmSync(p, { recursive: true, force: true }) };

/** Deletes the board's own junk under root; returns what went, one line each. A scratch dir younger than `scratchMinutes` may belong to a
 * landing in progress and stays. */
export function cleanJunk(state: BoardState, root: string, now: number, { fs = realFs, scratchMinutes = 60, ageOf = (p: string) => now - statSync(p).mtimeMs }: { fs?: Fs; scratchMinutes?: number; ageOf?: (path: string) => number } = {}): string[] {
  const freed: string[] = [], drop = (path: string, why: string) => { const n = fs.bytes(path); fs.remove(path); freed.push(`${path}: ${why}, ${(n / 1e6).toFixed(0)} MB`); };
  for (const t of state.tasks.values()) {
    const finished = t.state === 'cancelled' || (t.state === 'accepted' && (t.landed || !t.repo));
    for (const a of t.attempts) if (a.clone && a.clone.startsWith(root + '/') && fs.exists(a.clone) && (finished || (a !== t.attempts.at(-1) && a.state !== 'running' && a.state !== 'silent' && a.state !== 'paused')))
      drop(a.clone, finished ? `clone of ${t.state} ${t.id}` : `old clone of ${t.id}#${a.n}`);
  }
  for (const name of fs.list(root)) if (name.startsWith('land-') && ageOf(join(root, name)) > scratchMinutes * 60_000) drop(join(root, name), 'leftover landing scratch');
  return freed;
}

/** Writes what a cleanup freed to `cleanup.log` beside the board journal. */
export const logFreed = (boardDir: string, lines: string[], at = new Date()) => appendFileSync(join(boardDir, 'cleanup.log'), lines.map(l => `${at.toISOString()} ${l}\n`).join(''));

/** Why a new run or clone may not go ahead on disk now; undefined when it may. Under `minFreeGb` it cleans first (and calls
 * `logFreed`); only still under `stopFreeGb` after that does it refuse. A path cleanup cannot free (`canClean(path)` false, such
 * as '/' while the clones are on /mnt/data) is never cleaned for: cleaning elsewhere frees nothing there, so it is refused under
 * `stopFreeGb` with a note saying so. */
export function diskNote(paths: string[], o: { minFreeGb: number; stopFreeGb: number; canClean?: (path: string) => boolean }, free: (path: string) => number, cleanup: () => string[], logFreed: (lines: string[]) => void = () => {}): string | undefined {
  const canClean = o.canClean ?? (() => true);
  let cleaned = false;
  for (const path of paths) {
    let gb = free(path);
    if (canClean(path)) {
      if (gb < o.minFreeGb && !cleaned) { cleaned = true; const lines = cleanup(); logFreed(lines.length ? lines : ['nothing of its own to delete']); gb = free(path); }
      if (gb < o.stopFreeGb) return `${gb.toFixed(1)} GB free on ${path} after cleaning its own junk, under the ${o.stopFreeGb} GB floor.`;
    } else if (gb < o.stopFreeGb) {
      return `${gb.toFixed(1)} GB free on ${path}, under the ${o.stopFreeGb} GB floor (board clones live on another filesystem).`;
    }
  }
  return undefined;
}
