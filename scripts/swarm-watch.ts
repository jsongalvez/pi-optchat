// The read-only follower behind a Rex watch pane (src/board/watch.ts): prints one run's work as it arrives and exits on
// q/Esc/Ctrl+C, so closing the viewer is closing this command. It only reads files — a Pi run's saved session (its run record
// under <profile>/runs) or a free opencode run's per-run log under <profile>/swarm/opencode-runs — and never writes, never
// calls a model, never starts or moves an agent. A partial last line is held until its rest arrives.
// Usage: node --import tsx scripts/swarm-watch.ts <profileDir> <runId> [--log=<file> is not used with these]
//        node --import tsx scripts/swarm-watch.ts --log <file> [--pi]   (already-resolved file, for scripts and tests)
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { PiWatchDecoder, decodeOpencodeLine } from '../src/board/watch.ts';
import { boardDirectory } from '../src/board/board.ts';
import { runLogPath, readReceipts } from '../src/board/opencode.ts';
import { readRun } from '../src/run-record.ts';

const args = process.argv.slice(2);
const valueOf = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const positional = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
const logFile = valueOf('--log');
const profile = valueOf('--profile') ?? positional[0];
const run = valueOf('--run') ?? positional[1];
const asPi = args.includes('--pi');

if (!logFile && (!profile || !run)) {
  console.error('Usage: swarm-watch <profileDir> <runId> | swarm-watch --log <file> [--pi]');
  process.exit(2);
}

const ocRun = run?.startsWith('oc-') ?? false;
const file = logFile ?? (ocRun ? runLogPath(boardDirectory(profile!), run!) : undefined);
const piSession = (): string | undefined => {
  if (logFile) return asPi ? logFile : undefined;
  try { return readRun(profile!, run!).sessionFile; } catch { return undefined; }
};
const target = file ?? piSession();
if (!target) { console.log(`Watch ${run}: no transcript recorded for this run.`); process.exit(0); }
const pi = asPi || (!logFile && !ocRun);
const decoder = new PiWatchDecoder();
const say = (lines: string[]) => { for (const line of lines) process.stdout.write(`${line}\n`); };

console.log(`Watch ${run ?? target} — read-only · q/Esc closes`);

// A finished source ends the follower (the pane stays open via rex --keep-open, so the end remains readable): a Pi run
// whose record is no longer running, a free run whose receipt is on file. A --log file has neither, and follows until closed.
const finished = (): boolean => {
  if (logFile) return false;
  try {
    if (pi) return !['running', 'waiting', 'stopping', 'paused'].includes(readRun(profile!, run!).state);
    const m = run!.match(/^oc-(?:review-)?(.+)#(\d+)$/);
    return !!m && readReceipts(boardDirectory(profile!)).some(r => r.task === m[1] && r.attempt === Number(m[2]));
  } catch { return false; }
};
const decodeLine = (line: string) => {
  if (!pi) return decodeOpencodeLine(line);
  try {
    const entry = JSON.parse(line) as { type?: string; message?: Parameters<PiWatchDecoder['push']>[0] };
    return entry.type === 'message' && entry.message ? decoder.push(entry.message) : [];
  } catch { return []; }
};

let offset = 0, partial = '', stopping = false;
const stop = () => { if (!stopping) { stopping = true; try { process.stdin.setRawMode?.(false); } catch { /* not a terminal */ } process.exit(0); } };
process.stdin.on('data', (chunk: Buffer) => { if (chunk.includes(0x71) || chunk.includes(0x1b) || chunk.includes(0x03)) stop(); });
process.on('SIGINT', stop); process.on('SIGTERM', stop);
try { process.stdin.setRawMode?.(true); process.stdin.resume(); } catch { /* stdin is a pipe: 'q' still works, EOF ends us with the pane */ }

const poll = () => {
  if (stopping) return;
  try {
    if (!existsSync(target)) return;
    const size = statSync(target).size;
    if (size < offset) { offset = 0; partial = ''; }
    if (size > offset) {
      const fd = openSync(target, 'r');
      try {
        const buffer = Buffer.alloc(size - offset);
        readSync(fd, buffer, 0, buffer.length, offset);
        offset = size;
        const text = partial + buffer.toString('utf8');
        const lines = text.split('\n');
        partial = lines.pop() ?? '';
        for (const line of lines) say(decodeLine(line.replace(/\r$/, '')));
      } finally { closeSync(fd); }
    }
    if (offset === size && finished()) {
      if (partial.trim()) say(decodeLine(partial));
      stop();
    }
  } catch { /* the file may vanish or be mid-write; the next poll says it again */ }
};
poll();
setInterval(poll, 200).unref();
process.stdin.on('end', () => { if (!process.stdin.isTTY) stop(); });
