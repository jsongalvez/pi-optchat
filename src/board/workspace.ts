/** Writers' workspaces and landing. Each writer attempt gets its own git clone (own index, own objects) under the clone root on
 * /mnt/data, checked out at a base commit the board picks; never a worktree of a live checkout, so no two writers share an index
 * (the five-helper shared-index incident). Accepted commits land one at a time: a fresh clone of the current target, the worker's
 * commit fetched and merged, the merged change checked non-empty and in scope, the repo's tests run, then a plain push (never
 * forced). A worker clone is deleted only once its commit is in what was pushed. */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statfsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { BoardRefusal, type Board } from './board.ts';
import { git, outOfScope, tryGit } from './evidence.ts';
import { containedSha, repoPath, resolveDestination } from './destination.ts';
import { Serial } from './inbox.ts';
import { cleanJunk, diskNote, logFreed } from './disk.ts';
import type { Task } from './types.ts';

/** Free gigabytes on the filesystem holding path (or its nearest existing parent). */
export function freeGb(path: string) {
  let at = resolve(path);
  while (!existsSync(at)) at = resolve(at, '..');
  const s = statfsSync(at);
  return s.bavail * s.bsize / 1e9;
}
const run = (cwd: string, command: string, timeoutMs: number) => new Promise<{ ok: boolean; output: string }>(done => {
  execFile('bash', ['-c', command], { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
    done({ ok: !error, output: `${stdout}${stderr}`.slice(-4000) }));
});

/** Per-repository commands, keyed by the repository's path: setup in a fresh clone (install dependencies), derive (regenerate
 * derived files after a merge), test (must pass before a push). */
export interface RepoCommands { bootstrap?: string; derive?: string; test?: string; timeoutMinutes?: number }
export interface WorkspaceOptions { root: string; minFreeGb: number; stopFreeGb?: number; logFreed?: (lines: string[]) => void; commands?: (repo: string) => RepoCommands; warn?: (text: string) => void }

export class Workspaces {
  private readonly serial = new Serial();
  constructor(private readonly board: () => Board, private readonly options: WorkspaceOptions) {}
  private source(task: Task) {
    if (!task.repo) throw new BoardRefusal(`Task ${task.id} has no repository.`);
    const path = repoPath(task.repo.path);
    if (!tryGit(path, 'rev-parse', '--git-dir')) throw new BoardRefusal(`${path} is not a git repository.`);
    return path;
  }
  private roomCheck() {
    const note = diskNote([this.options.root], { minFreeGb: this.options.minFreeGb, stopFreeGb: this.options.stopFreeGb ?? 1 }, freeGb,
      () => cleanJunk(this.board().state, this.options.root, Date.now()), this.options.logFreed ?? (lines => logFreed(this.board().dir, lines)));
    if (note) throw new BoardRefusal(`${note} No new clone.`);
  }
  /** A fresh clone for attempt n, at the tip of the task's branch now. */
  prepare(task: Task, n: number) {
    const source = this.source(task), branch = task.repo!.branch;
    this.roomCheck();
    const base = tryGit(source, 'rev-parse', '--verify', `${branch}^{commit}`);
    if (!base) throw new BoardRefusal(`No branch ${branch} in ${source}.`);
    mkdirSync(this.options.root, { recursive: true });
    const clone = join(this.options.root, `${task.id}-${n}-${randomUUID().slice(0, 6)}`);
    git(this.options.root, 'clone', '-q', '--no-checkout', source, clone);
    git(clone, 'checkout', '-q', '-b', `swarm/${task.id}-${n}`, base);
    // A clone copies no local config: keep the author and the repo's own hooks (a relative hooks path lives in the clone too).
    for (const key of ['user.name', 'user.email']) { const v = tryGit(source, 'config', key); if (v) git(clone, 'config', key, v); }
    const hooks = tryGit(source, 'config', '--local', 'core.hooksPath');
    if (hooks && !isAbsolute(hooks)) git(clone, 'config', 'core.hooksPath', hooks);
    return { clone, base };
  }
  /** Lands an accepted task's commit; one landing at a time. Returns what happened, in words for the orchestrator. */
  integrate(task: Task) { return this.serial.run(() => this.land(task)); }
  private block(task: Task, note: string): never {
    this.board().do('system', { type: 'notice', task: task.id, text: `Integration of ${task.id} stopped: ${note}` });
    throw new BoardRefusal(`Not landed: ${note}`);
  }
  /** Deletes every attempt clone of a landed task: none is needed once its work is in what was pushed. */
  private dropClones(task: Task) {
    for (const a of task.attempts) if (a.clone?.startsWith(this.options.root + '/')) rmSync(a.clone, { recursive: true, force: true });
  }
  private async land(task: Task): Promise<string> {
    const board = this.board(), now = board.state.tasks.get(task.id);
    if (!now || now.state !== 'accepted') throw new BoardRefusal(`${task.id} is not accepted.`);
    if (now.landed) return `${task.id} already landed at ${now.landed}.`;
    const e = now.evidence;
    if (e?.kind !== 'commit') throw new BoardRefusal(`${task.id} has no commit to land.`);
    const source = this.source(now);
    // A task recorded without a destination gets it from the repository's tracked upstream, the way creation does; none: refused.
    const { branch, remote } = now.repo!.remote ? { branch: now.repo!.branch, remote: now.repo!.remote } : resolveDestination(now.repo!);
    const url = tryGit(source, 'remote', 'get-url', '--push', remote);
    if (!url) throw new BoardRefusal(`${source} has no remote ${remote}.`);
    this.roomCheck();
    const dir = join(this.options.root, `land-${task.id}-${randomUUID().slice(0, 6)}`);
    try {
      git(this.options.root, 'clone', '-q', '--branch', branch, url, dir);
      for (const key of ['user.name', 'user.email']) { const v = tryGit(source, 'config', key); if (v) git(dir, 'config', key, v); }
      const target = git(dir, 'rev-parse', 'HEAD');
      // The worker's clone may already be gone: the commit is then usable only if the destination clone already has it.
      tryGit(dir, 'fetch', '-q', e.repo, e.sha);
      if (tryGit(dir, 'cat-file', '-e', `${e.sha}^{commit}`) === undefined)
        this.block(now, `could not fetch ${e.sha} from ${e.repo}.`);
      // The reviewed work is already in the destination (the same commit, or the same patch under another sha): record it as
      // landed; no merge, no push, no empty landing.
      const present = containedSha(dir, e.sha, target);
      if (present) {
        board.do('system', { type: 'landed', task: task.id, sha: present,
          reason: present === e.sha ? `commit already on ${remote}/${branch}` : `same patch as ${e.sha} already on ${remote}/${branch}` });
        this.dropClones(now);
        return `${task.id} was already on ${remote}/${branch}: recorded as landed at ${present.slice(0, 10)}; nothing merged or pushed.`;
      }
      if (tryGit(dir, 'merge', '-q', '--no-ff', '--no-edit', '-m', `swarm: land ${task.id} (${task.title})`, e.sha) === undefined) {
        tryGit(dir, 'merge', '--abort'); this.block(now, `${e.sha} does not merge cleanly onto ${remote}/${branch} (${target.slice(0, 10)}); send it back for a new attempt on the current target.`);
      }
      const commands = this.options.commands?.(source) ?? {}, limit = (commands.timeoutMinutes ?? 20) * 60_000;
      if (commands.bootstrap) { const r = await run(dir, commands.bootstrap, limit); if (!r.ok) this.block(now, `bootstrap failed:\n${r.output}`); }
      if (commands.derive) {
        const r = await run(dir, commands.derive, limit);
        if (!r.ok) this.block(now, `deriving files failed:\n${r.output}`);
        git(dir, 'add', '-A');
        if (tryGit(dir, 'diff', '--cached', '--quiet') === undefined) git(dir, 'commit', '-q', '--no-verify', '-m', `swarm: regenerate derived files after ${task.id}`);
      }
      const files = git(dir, 'diff', '--name-only', target, 'HEAD').split('\n').filter(Boolean);
      if (!files.length) this.block(now, `merging ${e.sha} changes nothing on ${remote}/${branch}: empty landings are refused.`);
      const outside = outOfScope(now, files);
      if (outside.length) this.block(now, `the merged change touches files outside the task's paths: ${outside.join(', ')}.`);
      if (commands.test) { const r = await run(dir, commands.test, limit); if (!r.ok) this.block(now, `tests failed on the merged tree:\n${r.output}`); }
      const head = git(dir, 'rev-parse', 'HEAD');
      if (tryGit(dir, 'push', '-q', url, `HEAD:refs/heads/${branch}`) === undefined)
        this.block(now, `the push to ${remote}/${branch} was rejected (the target moved?); integrate again to land it on the new target. The worker clone is kept.`);
      board.do('system', { type: 'landed', task: task.id, sha: head });
      // The worker clones go only now: the accepted commit is in what was pushed.
      if (tryGit(dir, 'merge-base', '--is-ancestor', e.sha, head) !== undefined) this.dropClones(now);
      return `Landed ${task.id} on ${remote}/${branch} at ${head.slice(0, 10)} (${files.length} files).`;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
