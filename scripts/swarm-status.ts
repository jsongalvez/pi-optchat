// The swarm board of a profile, read-only, as text or JSON: for a terminal tab (Rex) or a script. Never writes.
// Usage: tsx scripts/swarm-status.ts <profile name or directory> [--json] [--all]
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Board, boardDirectory } from '../src/board/board.ts';
import { projection, statusText } from '../src/board/status.ts';
import { profilePath } from '../src/profiles.ts';

const args = process.argv.slice(2), target = args.find(a => !a.startsWith('--'));
if (!target) { console.error('Usage: swarm-status <profile|dir> [--json] [--all]'); process.exit(2); }
const dir = existsSync(join(target, 'swarm')) ? boardDirectory(target) : existsSync(join(target, 'board.jsonl')) ? target : boardDirectory(profilePath(target));
if (!existsSync(join(dir, 'board.jsonl'))) { console.log('No swarm board yet.'); process.exit(0); }
const view = projection(new Board(dir, { readOnly: true }).state, new Date());
console.log(args.includes('--json') ? JSON.stringify(view, null, 1) : statusText(view, { full: args.includes('--all') }));
