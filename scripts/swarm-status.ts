// The swarm board of a profile, read-only, as text or JSON: for a terminal tab (Rex) or a script. Never writes, never takes
// the profile lock, never calls a model. --watch redraws when the board's journal changes (a file watch, not a model poll).
// The text is the Alt+S board's layout (src/board/view.ts) at the terminal's width; --all shows finished tasks too, --width=N sets it.
// Usage: tsx scripts/swarm-status.ts <profile name or directory> [--json] [--all] [--watch] [--width=N]
import { existsSync, watch } from 'node:fs';
import { join } from 'node:path';
import { Board, boardDirectory } from '../src/board/board.ts';
import { projection } from '../src/board/status.ts';
import { boardLines } from '../src/board/view.ts';
import { profilePath } from '../src/profiles.ts';
import { readSettings } from '../src/board/settings.ts';
import { Spend } from '../src/board/spend.ts';

const args = process.argv.slice(2), target = args.find(a => !a.startsWith('--'));
if (!target) { console.error('Usage: swarm-status <profile|dir> [--json] [--all] [--watch] [--width=N]'); process.exit(2); }
const width = () => Number(args.find(a => a.startsWith('--width='))?.slice(8)) || process.stdout.columns || 100;
const dir = existsSync(join(target, 'swarm')) ? boardDirectory(target) : existsSync(join(target, 'board.jsonl')) ? target : boardDirectory(profilePath(target));
let spend: Spend | undefined;
const render = () => {
  if (!existsSync(join(dir, 'board.jsonl'))) return 'No swarm board yet.';
  try {
    const board = new Board(dir, { readOnly: true });
    spend ??= new Spend(() => board, () => [], () => readSettings(dir), () => undefined);
    // The header's usage line; spend per task needs the profile's usage ledger, which only the Pi holding the profile reads.
    const view = { ...projection(board.state, new Date()), quota: spend.quotaText() };
    return args.includes('--json') ? JSON.stringify(view, null, 1) : boardLines(view, { width: width(), showFinished: args.includes('--all') }).join('\n');
  } catch (error) { return `Board unreadable: ${error instanceof Error ? error.message : String(error)}`; }
};
if (!args.includes('--watch')) { console.log(render()); process.exit(0); }
let timer: NodeJS.Timeout | undefined;
const draw = () => { process.stdout.write(`\x1b[2J\x1b[H${render()}\n\n(read-only · ${new Date().toLocaleTimeString()} · --all shows finished)\n`); };
draw();
// The directory may not exist yet: watch the profile until it does. A minute's redraw keeps deadlines and ages current.
const watched = existsSync(dir) ? dir : join(dir, '..');
watch(watched, () => { clearTimeout(timer); timer = setTimeout(draw, 200); });
setInterval(draw, 60_000);
