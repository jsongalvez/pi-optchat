/** The one place a task's landing destination (repository + branch + remote) is derived. A push-bound task's destination comes from
 * what the caller named, else from the repository's tracked upstream; it is never guessed. Creation and integration both call this,
 * so a legacy task with a gap is filled the way a new one is, and an ambiguous or missing upstream is refused the same way. Also
 * here: whether a reviewed commit is already contained in a destination tip (the same commit, or the same patch under another
 * sha), shared by integration and by marking landed by hand. */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { BoardRefusal } from './board.ts';
import { tryGit } from './evidence.ts';
import type { RepoSpec } from './types.ts';

export const repoPath = (path: string) => resolve(path.replace(/^~(?=$|\/)/, process.env.HOME ?? '~'));

/** Fills a missing branch and remote of a push-bound repository from its tracked upstream; named parts are kept (the remote must exist). */
export function resolveDestination(spec: { path: string; branch?: string; remote?: string }): RepoSpec & { remote: string } {
  const path = repoPath(spec.path);
  if (!tryGit(path, 'rev-parse', '--git-dir')) throw new BoardRefusal(`${path} is not a git repository, so there is no landing destination.`);
  const remotes = (tryGit(path, 'remote') ?? '').split('\n').filter(Boolean);
  const branch = spec.branch || tryGit(path, 'symbolic-ref', '--short', 'HEAD');
  if (!branch) throw new BoardRefusal(`${path} has no checked-out branch to take a landing destination from; name repo, branch and remote.`);
  if (spec.remote) {
    if (!remotes.includes(spec.remote)) throw new BoardRefusal(`${path} has no remote ${spec.remote}.`);
    return { path: spec.path, branch, remote: spec.remote };
  }
  const remote = tryGit(path, 'config', `branch.${branch}.remote`), merges = (tryGit(path, 'config', '--get-all', `branch.${branch}.merge`) ?? '').split('\n').filter(Boolean);
  if (merges.length > 1) throw new BoardRefusal(`Branch ${branch} of ${path} has several upstream branches configured (${merges.join(', ')}), so its landing destination is ambiguous; name it.`);
  const merge = merges[0]?.replace(/^refs\/heads\//, '');
  if (!remote || remote === '.' || !merge) throw new BoardRefusal(`Branch ${branch} of ${path} tracks no upstream, so its landing destination is unknown; name the remote or set the upstream.`);
  if (!remotes.includes(remote)) throw new BoardRefusal(`Branch ${branch} of ${path} tracks ${remote}, which is not a configured remote.`);
  if (merge !== branch) throw new BoardRefusal(`Branch ${branch} of ${path} tracks ${remote}/${merge}, a different branch name; the landing destination is ambiguous, so name it.`);
  return { path: spec.path, branch, remote };
}

const gitOut = (repo: string, args: string[], input?: string) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', input, maxBuffer: 256 * 1024 * 1024 }).trim();

/** The commit on `target` that already contains `sha`'s work in `repo`, or undefined when it does not. The same commit is an
 * ancestor of the tip; the same patch under another sha (cherry-picked by hand) is every commit git cherry reports for
 * `sha`'s range as patch-equivalent ('-'), and then that commit is found by patch-id. A commit that is not there (or whose
 * object the repo does not have) gets undefined, so integration proceeds as usual. */
export function containedSha(repo: string, sha: string, target: string): string | undefined {
  if (tryGit(repo, 'cat-file', '-e', `${sha}^{commit}`) === undefined) return undefined;
  if (tryGit(repo, 'merge-base', '--is-ancestor', sha, target) !== undefined) return sha;
  const cherry = tryGit(repo, 'cherry', target, sha)?.split('\n').filter(Boolean);
  if (!cherry?.length || cherry.some(line => !line.startsWith('- '))) return undefined;
  try {
    const mine = gitOut(repo, ['patch-id', '--stable'], gitOut(repo, ['show', sha])).split(/\s+/)[0];
    for (const line of gitOut(repo, ['patch-id', '--stable'], gitOut(repo, ['log', '-p', '--no-merges', target, `^${sha}`])).split('\n')) {
      const [id, commit] = line.split(/\s+/);
      if (id === mine && commit) return commit;
    }
  } catch { /* the patch scan is best-effort: no match means not contained */ }
  return undefined;
}

/** Files `sha` touched: its diff to its first parent (a root commit: to the empty tree; a merge: to its first parent). */
export function commitFiles(repo: string, sha: string): string[] {
  const files = (tryGit(repo, 'diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha) ?? '').split('\n').filter(Boolean);
  if (files.length) return files;
  const parent = (tryGit(repo, 'rev-list', '--parents', '-n', '1', sha) ?? '').trim().split(/\s+/)[1];
  return parent ? (tryGit(repo, 'diff', '--name-only', parent, sha) ?? '').split('\n').filter(Boolean) : files;
}

/** The landed sha a mark_landed reason names: `rebased as <sha>` (short or full), else a full sha named in the reason. */
export function landedShaNamedIn(reason: string): string | undefined {
  return reason.match(/\brebased\s+as\s+`?([0-9a-fA-F]{7,40})\b/i)?.[1]
    ?? reason.match(/\b([0-9a-fA-F]{40})\b/)?.[1];
}
