// Runs each test file in its own Node test process with a wall-clock limit, so one file that hangs fails on its own instead of holding the whole suite (a hang in transcript.test.ts once ran for 17 hours). Node's --test-timeout limits single tests, not a file whose event loop never empties. A file that prints no node test summary (ℹ pass/ℹ fail) counts as failed, with the reason named: a missing summary must never sum in as "0 fail", or a test-then-push wrapper (`npm test && push`) would read a run that never reported as a pass (AM-7).
// Usage: tsx scripts/test.ts [files...]   (default: test/*.test.ts). TEST_FILE_TIMEOUT_S sets the limit (default 240). TEST_WORKERS sets how many files run at once (default: every core; the runner itself just waits on its children, so it needs none of the n-1 headroom Node's default keeps).
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';

const limit = Number(process.env.TEST_FILE_TIMEOUT_S ?? 240) * 1000;
const files = process.argv.slice(2).length ? process.argv.slice(2)
  : readdirSync('test').filter(name => name.endsWith('.test.ts')).sort().map(name => `test/${name}`);
const requested = Number(process.env.TEST_WORKERS);
const workers = Number.isFinite(requested) && requested >= 1 ? Math.floor(requested) : Math.max(1, availableParallelism());
const loader = ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', '--import', './scripts/test-loader.ts'];

type Result = { file: string; code: number | null; timedOut: boolean; ms: number; output: string };

function run(file: string): Promise<Result> {
  const start = Date.now();
  return new Promise(resolve => {
    const child = spawn(process.execPath, [...loader, '--import', './test/support.ts', '--test', file],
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

/** Node prints both summary lines for every file that actually ran to completion; absent either, that file never reported a result. */
const missingSummary = (r: Result) => !/^ℹ pass \d+/m.test(r.output) || !/^ℹ fail \d+/m.test(r.output);

const queue = [...files];
const results: Result[] = [];
await Promise.all(Array.from({ length: Math.min(workers, files.length) }, async () => {
  for (let file = queue.shift(); file; file = queue.shift()) {
    const result = await run(file);
    results.push(result);
    const missing = missingSummary(result);
    const ok = result.code === 0 && !result.timedOut && !missing;
    console.log(`${ok ? '✔' : '✖'} ${file} (${(result.ms / 1000).toFixed(1)}s)${result.timedOut ? ` timed out after ${limit / 1000}s` : ''}${missing ? ' missing node test summary (ℹ pass/ℹ fail)' : ''}`);
    if (!ok) console.log(result.output.split('\n').slice(-80).join('\n'));
  }
}));

const count = (key: string) => results.reduce((sum, r) => sum + Number(r.output.match(new RegExp(`^ℹ ${key} (\\d+)`, 'm'))?.[1] ?? 0), 0);
const missing = results.filter(missingSummary);
const failed = results.filter(r => r.code !== 0 || r.timedOut || missingSummary(r));
const noFiles = files.length === 0;
console.log(`\n${files.length} files, ${count('pass')} tests pass, ${count('fail')} fail, ${count('skipped')} skipped, ${missing.length} missing-summary; ${failed.length} files failed${failed.length ? ': ' + failed.map(r => r.file + (r.timedOut ? ' (timed out)' : missingSummary(r) ? ' (missing node test summary)' : '')).join(', ') : ''}${noFiles ? 'no test files ran (missing test summary)' : ''}`);
process.exit(failed.length || noFiles ? 1 : 0);
