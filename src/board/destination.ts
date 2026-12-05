/** The one place a task's landing destination (repository + branch + remote) is derived. A push-bound task's destination comes from
 * what the caller named, else from the repository's tracked upstream; it is never guessed. Creation and integration both call this,
 * so a legacy task with a gap is filled the way a new one is, and an ambiguous or missing upstream is refused the same way. */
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
