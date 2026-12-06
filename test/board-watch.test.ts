// Enter-to-Watch: Enter opens a read-only watch of the selected run (a Rex pane beside the board when the opener succeeds,
// the in-board view otherwise), d opens details, Esc/q returns to the same row, and the watched run stays pinned. The
// decoders turn Pi messages and free opencode JSON lines into text/tool lines without terminal controls or JSON dumps, and
// a free run's stdout reaches its per-run log file while it is still running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BoardScreen } from '../src/board/view.ts';
import type { BoardView, TaskRow } from '../src/board/status.ts';
import { appendRunChunk, readReceipts, runLogPath } from '../src/board/opencode.ts';
import { boardDirectory } from '../src/board/board.ts';
import { Swarm } from '../src/board/swarm.ts';
import type { Children } from '../src/agents.ts';
import { decodeOpencodeOutput, decodePiMessages, openRexWatch, rexSplitArgs, stripAnsi, watchLinesForRun } from '../src/board/watch.ts';
import { scratch } from './scratch.ts';

const row = (o: Partial<TaskRow> & { id: string }): TaskRow => ({
  title: o.id, state: 'queued', owes: 'orchestrator: start it', since: '', goal: `goal of ${o.id}`,
  attempts: 0, commits: [], ...o,
});
const fixture = (): BoardView => ({
  at: '2026-12-06T10:00:00.000Z', todos: [], problems: [], inbox: [],
  tasks: [
    row({ id: 't-run', title: 'Alpha run', state: 'claimed', attempt: '#1', attemptState: 'running', run: 'run-1', model: 'test/model', started: '2026-12-06T09:50:00.000Z', attempts: 1 }),
    row({ id: 't-queued', title: 'Queued task' }),
    row({ id: 't-done', title: 'Finished task', state: 'accepted', attempt: '#1', attemptState: 'finished', run: 'run-9', owes: 'nobody', attempts: 1, landed: 'abc123' }),
  ],
});
const DOWN = '\x1b[B', ESC = '\x1b';
const plain = (lines: string[]) => lines.join('\n');

test('Enter watches the pinned run read-only, d details, Esc/q return to the same row', () => {
  const view = fixture();
  const watched: (string | undefined)[] = [];
  let done = 0;
  const screen = new BoardScreen({ view: () => view, subscribe: () => () => {}, rows: () => 24, redraw: () => {}, done: () => done++,
    color: (_t, s) => s,
    watch: (task, run) => { watched.push(run); return [`Watch ${task.id} ${run}`, 'WATCHLINE alpha', 'WATCHLINE beta']; },
    watchPane: () => false });
  try {
    assert.match(plain(screen.render(100)), /Enter watch · d details/, 'the footer names the new keys');
    screen.handleInput('\r');
    let text = plain(screen.render(100));
    assert.match(text, /WATCHLINE alpha/, 'Enter opens the watch, not details');
    assert.doesNotMatch(text, /goal of t-run/, 'details did not open');
    assert.match(text, /swarm ·/, 'the board header stays visible above the watch');
    assert.match(text, /› .*Alpha run/, 'the selected row stays visible above the watch');
    assert.match(text, /Esc\/q back/, 'the footer says how to leave');
    // Typing into the watch changes nothing: no details, no finished toggle, no close.
    for (const key of ['x', 'd', 'f', '\r']) screen.handleInput(key);
    text = plain(screen.render(100));
    assert.match(text, /WATCHLINE alpha/, 'keys in the watch do not leave or mutate it');
    assert.equal(done, 0);
    // The run is pinned: the task moving to a next attempt behind the watch does not take it over.
    view.tasks[0] = { ...view.tasks[0], run: 'run-2', attempt: '#2' };
    screen.render(100);
    assert.equal(watched.at(-1), 'run-1', 'the watch still shows the run Enter opened');
    screen.handleInput(ESC);
    text = plain(screen.render(100));
    assert.doesNotMatch(text, /WATCHLINE/, 'Esc closed the watch');
    assert.match(text, /› .*Alpha run/, 'Esc returns to the same row');
    assert.match(text, /Show finished \(1\)/, 'the f pressed inside the watch did not toggle finished');
    assert.doesNotMatch(text, /Finished task/, 'finished rows stay hidden');
    // d opens details; q also leaves them.
    screen.handleInput('d');
    text = plain(screen.render(100));
    assert.match(text, /goal of t-run/, 'd opens details');
    assert.match(text, /t-run · claimed/, 'details carry the ID, as before');
    screen.handleInput('q');
    assert.match(plain(screen.render(100)), /Alpha run/, 'q leaves details for the list');
    // q closes the watch too, and once finished rows are shown Enter watches a finished run.
    screen.handleInput('\r'); screen.handleInput('q');
    assert.doesNotMatch(plain(screen.render(100)), /WATCHLINE/, 'q closes the watch');
    screen.handleInput('f'); screen.handleInput(DOWN); screen.handleInput(DOWN);
    screen.handleInput('\r');
    screen.render(100);
    assert.equal(watched.at(-1), 'run-9', 'Enter on a finished row watches its run');
    assert.equal(done, 0, 'the board never closed');
  } finally { screen.dispose(); }
});

test('Enter opens the Rex pane when the opener succeeds and falls back in-board when it refuses', () => {
  const view = fixture();
  const panes: { run: string | undefined; width: number }[] = [];
  let open = true;
  const screen = new BoardScreen({ view: () => view, subscribe: () => () => {}, rows: () => 24, redraw: () => {}, done: () => {},
    color: (_t, s) => s,
    watch: (task, run) => run ? [`Watch ${task.id} ${run}`, 'WATCHLINE'] : ['Not started — this row has no run to watch yet.'],
    watchPane: (_task, run, width) => { panes.push({ run, width }); return open; } });
  try {
    screen.render(80);
    screen.handleInput('\r');
    assert.deepEqual(panes, [{ run: 'run-1', width: 80 }], 'the pane opener got the selected run at the board width');
    assert.doesNotMatch(plain(screen.render(80)), /WATCHLINE/, 'a pane beside the board means no in-board watch opens');
    open = false;
    screen.handleInput('\r');
    assert.match(plain(screen.render(80)), /WATCHLINE/, 'no pane (Rex absent or unwatched) means the in-board fallback');
    screen.handleInput(ESC);
    screen.handleInput(DOWN); // the queued row: no run to watch
    screen.handleInput('\r');
    assert.match(plain(screen.render(80)), /Not started/, 'a queued row says not started instead of opening an empty pane');
  } finally { screen.dispose(); }
});

test('decoders: opencode JSON to text/tool lines, Pi messages to text/tools/results, controls stripped', () => {
  const raw = [
    '{"type":"step_start","part":{"id":"s1"}}',
    '{"type":"text","part":{"type":"text","text":"working on it\\nsecond line"}}',
    '{"type":"tool_use","part":{"type":"tool","tool":"bash","state":{"status":"completed","output":"file list\\n"}}}',
    '\x1b[31mplain stderr line\x1b[0m',
    '{"type":"step_finish","part":{"tokens":{"input":3,"output":1}}}',
    '{"type":"text","part":{"text":"cut of', // a partial line at the end: skipped, never dumped
  ].join('\n');
  const lines = decodeOpencodeOutput(raw);
  assert.deepEqual(lines, ['working on it', 'second line', '› bash', 'file list', 'plain stderr line']);
  assert.doesNotMatch(lines.join('\n'), /\{"type"|part|step_/);
  assert.equal(stripAnsi('\x1b]0;title\x07\x1b[1mbold\x1b[0m'), 'bold');

  const pi = decodePiMessages([
    { role: 'user', content: [{ type: 'text', text: 'THE BRIEF' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'Listing files.' }, { type: 'toolCall', name: 'bash', arguments: { command: 'ls -la\nrm x' } }] },
    { role: 'toolResult', toolName: 'bash', content: [{ type: 'text', text: 'a.txt\nb.txt' }] },
    { role: 'user', content: 'guidance from the lead' },
    { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
  ]);
  assert.deepEqual(pi, ['Listing files.', '› bash: ls -la', 'a.txt', 'b.txt', '› guidance from the lead', 'Done.']);
});

test('watchLinesForRun: Pi stream, free log file, no-transcript receipt, not started, disconnected', () => {
  const dir = scratch('watch-lines-');
  try {
    const boardDir = boardDirectory(join(dir, 'profile'));
    const base = row({ id: 't1', title: 'T', state: 'claimed', attemptState: 'running', run: 'run-1', attempts: 1 });
    const pi = watchLinesForRun({ task: base, run: 'run-1', boardDir, live: true, role: 'worker',
      piMessages: [{ role: 'user', content: 'brief' }, { role: 'assistant', content: [{ type: 'text', text: 'hello from the run' }] }] });
    assert.match(pi[0], /Watch T · run-1 · worker · live/);
    assert.ok(pi.includes('hello from the run'));

    const oc = { ...base, id: 't2', run: 'oc-t2#1' };
    appendRunChunk(boardDir, 'oc-t2#1', '{"type":"text","part":{"text":"free text\\n"}}\n{"type":"step_finish","part":{}}\n');
    const free = watchLinesForRun({ task: oc, run: 'oc-t2#1', boardDir, live: true });
    assert.match(free[0], /worker · free opencode · live/);
    assert.ok(free.includes('free text'), 'the free run shows from its log file');
    assert.doesNotMatch(free.join('\n'), /step_finish|tokens/);

    const old = watchLinesForRun({ task: { ...oc, report: 'worker: submitted abc' }, run: 'oc-t2#1', boardDir: boardDirectory(join(dir, 'other')), live: false });
    assert.match(old.join('\n'), /Latest: worker: submitted abc/);
    assert.match(old.join('\n'), /No transcript recorded for this run\./, 'a run from before the log shows its receipt, said plainly');

    assert.match(watchLinesForRun({ task: row({ id: 't3' }), run: undefined, boardDir }).join('\n'), /Not started/);
    const gone = watchLinesForRun({ task: base, run: 'run-1', boardDir, live: false, piMessages: [] });
    assert.match(gone.join('\n'), /disconnected — this run is no longer live here/);
  } finally { /* scratch cleans itself */ }
});

test('Rex pane plan: own block only, app client required, split right or below, files-only follower', () => {
  const calls: string[][] = [];
  const exec = (args: string[]) => {
    calls.push(args);
    if (args[0] === 'whoami') return JSON.stringify({ block_id: 'block:mine', session_id: 'session:mine' });
    if (args[0] === 'client') return JSON.stringify({ clients: [
      { info: { kind: 'cli' }, connection_state: 'connected' },
      { info: { kind: 'app' }, connection_state: 'connected', session_ids: ['session:mine'] }] });
    return '{}';
  };
  assert.equal(openRexWatch({ profileDirectory: '/prof', run: 'run-1', label: 't1 watch', width: 120, exec }), true);
  const split = calls.find(a => a[0] === 'split')!;
  assert.ok(split.includes('block:mine') && split.includes('--split=right') && split.includes('--focus=false') && split.includes('--shell=none'));
  assert.ok(split.includes('/prof') && split.includes('--run') && split.includes('run-1') && split.some(a => a.endsWith('scripts/swarm-watch.ts')), 'the follower reads this run');
  calls.length = 0;
  assert.equal(openRexWatch({ profileDirectory: '/prof', run: 'run-1', label: 't1 watch', width: 80, exec }), true);
  assert.ok(calls.find(a => a[0] === 'split')!.includes('--split=below'), 'a narrow board splits below, not beside');
  assert.deepEqual(rexSplitArgs('b', 'l', ['cmd'], 100).slice(0, 3), ['split', '-b', 'b']);

  const noWatcher = (args: string[]) => args[0] === 'whoami' ? JSON.stringify({ block_id: 'b', session_id: 's' })
    : JSON.stringify({ clients: [{ info: { kind: 'cli' }, session_ids: ['s'] }] });
  assert.equal(openRexWatch({ profileDirectory: '/prof', run: 'r', label: 'l', width: 120, exec: noWatcher }), false, 'a CLI probe is not a watcher');
  assert.equal(openRexWatch({ profileDirectory: '/prof', run: 'r', label: 'l', width: 120, exec: () => { throw new Error('no rex'); } }), false, 'no rex means the in-board fallback');
});

const until = async (what: string, ok: () => boolean) => { const end = Date.now() + 15000; while (!ok()) { if (Date.now() > end) throw new Error(`Timed out: ${what}`); await new Promise(r => setTimeout(r, 20)); } };

test('the follower script streams a decoded log, holds a partial line, and q closes it', async () => {
  const dir = scratch('watch-follow-'), file = join(dir, 'oc-t#1.log');
  writeFileSync(file, '{"type":"text","part":{"text":"first seen\\n"}}\n');
  const script = fileURLToPath(new URL('../scripts/swarm-watch.ts', import.meta.url));
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', script, '--log', file], { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout!.on('data', c => out += c);
  child.stderr!.on('data', c => err += c);
  try {
    await until('first line decoded', () => out.includes('first seen'));
    writeFileSync(file, readFileSync(file, 'utf8') + '{"type":"text","part":{"text":"sec');
    await new Promise(r => setTimeout(r, 600));
    assert.doesNotMatch(out, /sec/, 'a partial line is held, not printed half-parsed');
    writeFileSync(file, readFileSync(file, 'utf8') + 'ond seen"}}\n');
    await until('completed line decoded', () => out.includes('second seen'));
    child.stdin!.write('q');
    const code = await new Promise<number | null>((resolve, reject) => { child.on('close', resolve); setTimeout(() => reject(new Error(`follower did not exit on q; out=${out} err=${err}`)), 10000); });
    assert.equal(code, 0);
  } finally { child.kill('SIGKILL'); }
});

test('free worker output lands in its profile log file while the run is still going', async () => {
  const dir = scratch('watch-oc-'), profile = join(dir, 'profile'), bin = join(dir, 'bin');
  const oldPath = process.env.PATH;
  const sh = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();
  try {
    mkdirSync(bin); mkdirSync(boardDirectory(profile), { recursive: true });
    writeFileSync(join(bin, 'opencode'), `#!/bin/bash
if [ "$1" = models ]; then printf 'opencode/tinsel-alpha-free\\n'; exit 0; fi
echo '{"type":"text","part":{"text":"EARLYOUTPUT\\n"}}'
sleep 2
echo x >> work.txt; git add work.txt; git -c user.email=a@b -c user.name=w commit -qm work
echo '{"type":"step_finish","part":{"tokens":{"input":5,"output":1}}}'
`);
    chmodSync(join(bin, 'opencode'), 0o755);
    process.env.PATH = `${bin}:${oldPath}`;
    const source = join(dir, 'src'); mkdirSync(source);
    sh(source, 'init', '-q', '-b', 'main'); writeFileSync(join(source, 'a.txt'), 'a');
    sh(source, 'add', '.'); sh(source, '-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'base');
    writeFileSync(join(boardDirectory(profile), 'settings.json'), JSON.stringify({ minFreeGb: 0, cloneRoot: dir }));
    const workspace = { prepare: (t: any, n: number) => { const clone = join(dir, `clone-${t.id}-${n}`); sh(dir, 'clone', '-q', source, clone); return { clone, base: sh(clone, 'rev-parse', 'HEAD') }; }, integrate: async () => '' };
    const children = { spawnBound: async () => 'unused', history: { records: new Map() }, working: [], close: async () => {} } as unknown as Children;
    const swarm = new Swarm({ profileDirectory: profile, children: () => children, lead: async () => {}, userSaid: () => true, compress: async s => s.source, cwd: () => dir,
      relayModel: () => ({}), warn: () => {}, usage: () => [], workspace });
    try {
      const board = swarm.open();
      board.do('lead', { type: 'create', task: { id: 'tw', words: 'go', title: 'tw', goal: 'g', repo: { path: source, branch: 'main' } } });
      assert.match(await swarm.startWorker('tw', 'do it', { model: 'opencode/tinsel-alpha-free', thinking: 'max' }), /Started tw#1 as oc-tw#1/);
      const log = runLogPath(boardDirectory(profile), 'oc-tw#1');
      await until('early output in the log file', () => existsSync(log) && readFileSync(log, 'utf8').includes('EARLYOUTPUT'));
      assert.ok(swarm.opencodeLive.has('oc-tw#1'), 'the output was in the file while the run was still going, not only at its end');
      await until('tw submitted', () => board.state.tasks.get('tw')?.state === 'submitted');
      const whole = readFileSync(log, 'utf8');
      assert.ok(whole.includes('EARLYOUTPUT') && whole.includes('step_finish'), 'the finished log holds the whole output, once');
      assert.equal(whole.split('EARLYOUTPUT').length - 1, 1, 'streamed output is not written again at the end');
      assert.equal(readReceipts(boardDirectory(profile)).filter(r => r.task === 'tw').length, 1);
    } finally { await swarm.close(); }
  } finally { process.env.PATH = oldPath; }
});
