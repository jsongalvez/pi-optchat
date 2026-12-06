// Renders the swarm board from a fixed fixture board, at the widths given, and walks the full screen's keys (select, details,
// back, show finished), plus the row under the prompt. Writes the fixture under the directory given (default: a fresh temp dir).
// Usage: tsx scripts/swarm-board-demo.ts [--dir=<scratch dir>] [80 160 ...]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Board } from '../src/board/board.ts';
import { projection, type BoardView } from '../src/board/status.ts';
import { BoardScreen, boardLines, swarmRow } from '../src/board/view.ts';

const args = process.argv.slice(2), widths = args.filter(a => /^\d+$/.test(a)).map(Number);
const scratch = mkdtempSync(join(args.find(a => a.startsWith('--dir='))?.slice(6) ?? tmpdir(), 'swarm-board-demo-'));
let clock = Date.parse('2026-12-05T09:00:00Z');
const board = new Board(join(scratch, 'swarm'), { now: () => new Date(clock), projection: false });
const at = (minutes: number) => { clock = Date.parse('2026-12-05T09:00:00Z') + minutes * 60_000; };
const sha = (c: string) => c.repeat(40), base = sha('a');
board.do('lead', { type: 'authorize', id: 'a1', words: 'build the board screen and test it', scope: 'pi-optchat board', operations: ['research', 'build'], policy: 'swarm-v1' });
const task = (id: string, title: string, model: string, deps: string[] = []) =>
  board.do('lead', { type: 'create', task: { id, title, goal: `${title}. Done when the owner can read it at a glance.`, auth: 'a1', worker: { model, thinking: 'medium' }, deps } });
task('board-ui', 'Board screen like agy', 'anthropic/claude-opus-4-7');
task('quota-gate', 'Gate runs by their own service quota', 'openai-codex/gpt-6.2-sol');
task('judge-cal', 'Calibrate the literary judge on holdout chapters', 'opencode-go/deepseek-v4.1-flash');
task('ko-slice', 'Korean benchmark slice, two chapters', 'anthropic/claude-opus-4-7', ['judge-cal']);
task('readme', 'README points to the board', 'opencode-go/deepseek-v4.1-flash');
task('old-idea', 'Narrator overview (dropped)', 'anthropic/claude-opus-4-7');
const run = (id: string, n: number, minutes: number) => { at(minutes); board.do('system', { type: 'claim', task: id }); board.do('system', { type: 'bind', task: id, attempt: n, run: `run-${id}-${n}` }); };
run('readme', 1, 2); at(9);
board.do('worker:readme#1', { type: 'submit', task: 'readme', attempt: 1, evidence: { kind: 'commit', repo: '/home/ubuntu/Work/pi-optchat', base, sha: sha('b'), files: ['README.md'] }, note: 'one line added under Usage' });
at(14); board.do('reviewer:readme#1', { type: 'review', task: 'readme', verdict: 'pass', reason: 'The pointer is right and short.' });
at(15); board.do('orchestrator', { type: 'accept', task: 'readme' });
run('quota-gate', 1, 5); at(40); board.do('system', { type: 'silent', task: 'quota-gate', attempt: 1 });
run('judge-cal', 1, 10); at(30);
board.do('worker:judge-cal#1', { type: 'submit', task: 'judge-cal', attempt: 1, evidence: { kind: 'file', path: '/mnt/data/lake/judge/cal.md', sha256: sha('c').slice(0, 64).padEnd(64, 'c'), bytes: 4200 }, note: 'judge agrees with references on 9 of 10 pairs' });
at(32); board.do('reviewer:judge-cal#1', { type: 'review', task: 'judge-cal', verdict: 'send_back', reason: 'The holdout chapters were seen in dev; rerun on unseen ones.' });
run('judge-cal', 2, 35);
run('board-ui', 1, 20); at(50); board.do('system', { type: 'progress', task: 'board-ui', attempt: 1 });
at(52); board.do('orchestrator', { type: 'block', task: 'ko-slice', reason: 'owner', note: 'Which Korean novel may we use as fuel?' });
at(53); board.do('orchestrator', { type: 'cancel', task: 'old-idea', reason: 'the owner chose the compact board' });
at(60);
const view = (): BoardView => {
  const v = projection(board.state, new Date(clock));
  const cost: Record<string, [number, number]> = { 'board-ui': [1.84, 412_000], 'quota-gate': [0.62, 150_000], 'judge-cal': [0.31, 220_000], readme: [0.04, 18_000] };
  for (const t of v.tasks) if (cost[t.id]) t.cost = { usd: cost[t.id][0], tokens: cost[t.id][1], cacheRead: Math.round(cost[t.id][1] * 0.7), unknown: 0 };
  return { ...v, spend: { usd: 2.81, tokens: 800_000, unknown: 0, coverage: 'board runs only' }, quota: 'claude 5h 41% wk 17% · plus 5h 36% wk 20% · go mo 94% wk 12% · read 09:58' };
};
const activity = (id: string) => id === 'run-board-ui-1' ? 'editing files' : id === 'run-judge-cal-2' ? 'running a command' : undefined;
const rule = (w: number, label: string) => `${'═'.repeat(3)} ${label} (${w} cols) ${'═'.repeat(Math.max(0, w - label.length - 12))}`;
for (const width of widths.length ? widths : [80, 160]) {
  console.log(rule(width, 'text: /optchat swarm, Rex tab'));
  console.log(boardLines(view(), { width, activity }).join('\n'));
  console.log(rule(width, 'row under the prompt'));
  console.log(swarmRow(view(), width).join('\n'));
  const screen = new BoardScreen({ view, subscribe: () => () => {}, rows: () => 30, redraw: () => {}, done: () => console.log('(closed)'), color: (_t, s) => s, activity });
  const show = (label: string, keys: string[]) => { for (const k of keys) screen.handleInput(k); console.log(rule(width, `Alt+S after ${label}`)); console.log(screen.render(width).join('\n')); };
  show('opening', []);
  show('Down Down Down', ['\x1b[B', '\x1b[B', '\x1b[B']);
  show('Enter (watch)', ['\r']);
  show('Esc', ['\x1b']);
  show('d (details)', ['d']);
  show('Esc', ['\x1b']);
  show('f', ['f']);
  screen.handleInput('\x1b'); screen.dispose();
}
// Every task finished: the row says Done.
at(70); board.do('orchestrator', { type: 'cancel', task: 'quota-gate', reason: 'demo' }); board.do('orchestrator', { type: 'cancel', task: 'judge-cal', reason: 'demo' });
board.do('orchestrator', { type: 'cancel', task: 'ko-slice', reason: 'demo' }); board.do('orchestrator', { type: 'cancel', task: 'board-ui', reason: 'demo' });
console.log(rule(80, 'row when all finished')); console.log(swarmRow(view(), 80).join('\n'));
rmSync(scratch, { recursive: true, force: true });
