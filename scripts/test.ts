// Runs each test file in its own Node test process with a wall-clock limit, so one file that hangs fails on its own instead of holding the whole suite (a hang in transcript.test.ts once ran for 17 hours). Node's --test-timeout limits single tests, not a file whose event loop never empties.
// Usage: tsx scripts/test.ts [files...]   (default: test/*.test.ts). TEST_FILE_TIMEOUT_S sets the limit (default 240).
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';

const limit = Number(process.env.TEST_FILE_TIMEOUT_S ?? 240) * 1000;
const files = process.argv.slice(2).length ? process.argv.slice(2)
  : readdirSync('test').filter(name => name.endsWith('.test.ts')).sort().map(name => `test/${name}`);
const workers = Math.max(1, availableParallelism() - 1); // node --test's own default file concurrency

type Result = { file: string; code: number | null; timedOut: boolean; ms: number; output: string };

function run(file: string): Promise<Result> {
  const start = Date.now();
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--import', './test/support.ts', '--test', file],
      { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // Kill the file's whole process tree: a test may have started its own children.
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
      else try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }, limit);
    child.on('close', code => { clearTimeout(timer); resolve({ file, code, timedOut, ms: Date.now() - start, output }); });
  });
}

const queue = [...files];
const results: Result[] = [];
await Promise.all(Array.from({ length: Math.min(workers, files.length) }, async () => {
  for (let file = queue.shift(); file; file = queue.shift()) {
    const result = await run(file);
    results.push(result);
    const ok = result.code === 0 && !result.timedOut;
    console.log(`${ok ? '✔' : '✖'} ${file} (${(result.ms / 1000).toFixed(1)}s)${result.timedOut ? ` timed out after ${limit / 1000}s` : ''}`);
    if (!ok) console.log(result.output.split('\n').slice(-80).join('\n'));
  }
}));

const count = (key: string) => results.reduce((sum, r) => sum + Number(r.output.match(new RegExp(`^ℹ ${key} (\\d+)`, 'm'))?.[1] ?? 0), 0);
const failed = results.filter(r => r.code !== 0 || r.timedOut);
console.log(`\n${files.length} files, ${count('pass')} tests pass, ${count('fail')} fail, ${count('skipped')} skipped; ${failed.length} files failed${failed.length ? ': ' + failed.map(r => r.file + (r.timedOut ? ' (timed out)' : '')).join(', ') : ''}`);
process.exit(failed.length ? 1 : 0);
