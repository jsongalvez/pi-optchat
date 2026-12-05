/** Builds a submission's evidence from what is really there, so a worker cannot claim more than it did: the changed files come
 * from git, not from the worker; a file is frozen by its hash. Refuses empty or out-of-scope evidence before the board sees it. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { Evidence, Task } from './types.ts';
import { BoardRefusal } from './board.ts';

export const git = (repo: string, ...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const tryGit = (repo: string, ...args: string[]) => { try { return git(repo, ...args); } catch { return undefined; } };

/** A path pattern: a plain path covers itself and everything under it; '*' matches within one segment, '**' across segments. */
export function covers(pattern: string, path: string) {
  const clean = pattern.replace(/^\.\//, '').replace(/\/+$/, '');
  if (clean === '' || clean === '.') return true;
  if (!/[*?]/.test(clean)) return path === clean || path.startsWith(`${clean}/`);
  const source = clean.split(/(\*\*\/|\*\*|\*|\?)/).map(part => part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*'
    : part === '?' ? '[^/]' : part.replace(/[.+^$(){}|[\]\\]/g, '\\$&')).join('');
  return new RegExp(`^${source}$`).test(path);
}
/** Files outside the task's owned and derived paths. A task that owns nothing has no write scope to check. */
export function outOfScope(task: Pick<Task, 'owned' | 'derived'>, files: string[]) {
  if (!task.owned.length) return [];
  return files.filter(f => !task.owned.some(p => covers(p, f)) && !task.derived.some(p => covers(p, f)));
}

export type Claim = { kind: 'commit'; repo?: string; sha?: string } | { kind: 'file'; path: string } | { kind: 'no_change'; reason: string };
/** Evidence for a task's current attempt from the worker's claim; base is the attempt's assigned base commit. Throws BoardRefusal. */
export function buildEvidence(task: Pick<Task, 'owned' | 'derived'>, claim: Claim, base: string | undefined, cwd: string): Evidence {
  if (claim.kind === 'no_change') {
    if (!claim.reason?.trim()) throw new BoardRefusal('A no-change verdict needs its reason.');
    return { kind: 'no_change', reason: claim.reason.trim() };
  }
  if (claim.kind === 'file') {
    const path = isAbsolute(claim.path) ? claim.path : resolve(cwd, claim.path);
    if (!existsSync(path) || !statSync(path).isFile()) throw new BoardRefusal(`No file at ${path}.`);
    const bytes = readFileSync(path);
    if (!bytes.length) throw new BoardRefusal(`${path} is empty; an empty file is not evidence.`);
    return { kind: 'file', path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  }
  const repo = resolve(cwd, claim.repo || '.');
  const sha = tryGit(repo, 'rev-parse', '--verify', `${claim.sha || 'HEAD'}^{commit}`);
  if (!sha) throw new BoardRefusal(`No commit ${claim.sha ?? 'HEAD'} in ${repo}.`);
  const from = base ?? tryGit(repo, 'rev-parse', `${sha}^`);
  if (!from) throw new BoardRefusal('The commit has no base to compare with.');
  if (tryGit(repo, 'merge-base', '--is-ancestor', from, sha) === undefined) throw new BoardRefusal(`Commit ${sha} does not build on the assigned base ${from}.`);
  const files = git(repo, 'diff', '--name-only', from, sha).split('\n').filter(Boolean);
  if (!files.length) throw new BoardRefusal(`Commit ${sha} changes nothing against its base ${from}: empty commits are refused. Stage and commit the work in your own clone, or submit a no-change verdict.`);
  const outside = outOfScope(task, files);
  if (outside.length) throw new BoardRefusal(`Commit changes files outside the task's owned paths: ${outside.join(', ')}.`);
  return { kind: 'commit', repo, base: from, sha, files };
}
/** Whether a file's evidence still holds: the bytes reviewed are the bytes submitted. */
export function fileUnchanged(e: Extract<Evidence, { kind: 'file' }>) {
  try { return createHash('sha256').update(readFileSync(e.path)).digest('hex') === e.sha256; } catch { return false; }
}
