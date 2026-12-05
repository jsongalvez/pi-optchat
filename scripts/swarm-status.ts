// The swarm board of a profile, read-only, as text or JSON: for a terminal tab (Rex) or a script. Never writes, never takes
// the profile lock, never calls a model. --watch redraws when the board's journal changes (a file watch, not a model poll).
// Usage: tsx scripts/swarm-status.ts <profile name or directory> [--json] [--all] [--watch]
import { existsSync, watch } from 'node:fs';
import { join } from 'node:path';
import { Board, boardDirectory } from '../src/board/board.ts';
import { projection, statusText } from '../src/board/status.ts';
import { profilePath } from '../src/profiles.ts';

const args = process.argv.slice(2), target = args.find(a => !a.startsWith('--'));
if (!target) { console.error('Usage: swarm-status <profile|dir> [--json] [--all] [--watch]'); process.exit(2); }
const dir = existsSync(join(target, 'swarm')) ? boardDirectory(target) : existsSync(join(target, 'board.jsonl')) ? target : boardDirectory(profilePath(target));
const render = () => {
  if (!existsSync(join(dir, 'board.jsonl'))) return 'No swarm board yet.';
  try {
    const view = projection(new Board(dir, { readOnly: true }).state, new Date());
    return args.includes('--json') ? JSON.stringify(view, null, 1) : statusText(view, { full: args.includes('--all') });
  } catch (error) { return `Board unreadable: ${error instanceof Error ? error.message : String(error)}`; }
};
if (!args.includes('--watch')) { console.log(render()); process.exit(0); }
let timer: NodeJS.Timeout | undefined;
const draw = () => { process.stdout.write(`\x1b[2J\x1b[HSwarm board · ${new Date().toLocaleTimeString()} · read-only\n\n${render()}\n`); };
draw();
// The directory may not exist yet: watch the profile until it does. A minute's redraw keeps deadlines and ages current.
const watched = existsSync(dir) ? dir : join(dir, '..');
watch(watched, () => { clearTimeout(timer); timer = setTimeout(draw, 200); });
setInterval(draw, 60_000);
