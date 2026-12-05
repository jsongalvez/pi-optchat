// Guards delivery across crashes: a process killed between recording a submission and waking its reviewer, or between the
// reviewer keeping the item and the board acknowledging it, neither loses the review nor delivers it twice.
import { test } from 'node:test';
import { scratch } from './scratch.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Board } from '../src/board/board.ts';
import { drain, deliveryTag, type Receiver } from '../src/board/inbox.ts';

const kill = (dir: string, store: string, phase: string) => {
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', '--import', new URL('../scripts/test-loader.ts', import.meta.url).href, 'test/fixtures/board-crash.ts', dir, store, phase], { encoding: 'utf8' });
  assert.equal(r.signal, 'SIGKILL', `${phase} did not die where planned: ${r.stderr}`);
};
const reviewer = (store: string): Receiver => ({
  received: id => existsSync(store) && readFileSync(store, 'utf8').includes(deliveryTag(id)),
  deliver: d => appendFileSync(store, `${deliveryTag(d.id)} ${d.text.split('\n')[0]}\n`),
});
const copies = (store: string) => existsSync(store) ? readFileSync(store, 'utf8').split('\n').filter(l => l.startsWith('[delivery ')).length : 0;

test('killed after the record and before the wake: the reopened board delivers the review once', async () => {
  const dir = scratch('crash-'), store = join(dir, 'reviewer.log');
  kill(dir, store, 'after-commit');
  const board = new Board(dir);
  assert.equal(board.state.tasks.get('t1')!.state, 'submitted');
  const first = await drain(board, to => to.startsWith('reviewer:'), reviewer(store));
  assert.equal(first.delivered.length, 1); assert.equal(copies(store), 1);
  const again = await drain(new Board(dir), to => to.startsWith('reviewer:'), reviewer(store));
  assert.equal(again.delivered.length + again.alreadyHeld.length, 0, 'nothing left to deliver after the ack');
  assert.equal(copies(store), 1);
});

test('killed after the recipient kept the item and before the ack: reopening acknowledges it without a second delivery', async () => {
  const dir = scratch('crash-'), store = join(dir, 'reviewer.log');
  kill(dir, store, 'after-commit');
  kill(dir, store, 'after-receive');
  assert.equal(copies(store), 1);
  const board = new Board(dir);
  assert.equal(board.pending(to => to.startsWith('reviewer:')).length, 1, 'still pending: the ack never happened');
  const result = await drain(board, to => to.startsWith('reviewer:'), reviewer(store));
  assert.deepEqual([result.delivered.length, result.alreadyHeld.length], [0, 1]);
  assert.equal(copies(store), 1, 'no duplicate wake');
  assert.equal(new Board(dir).pending(to => to.startsWith('reviewer:')).length, 0);
});

test('non-vacuity: a receiver that does not check its own store does deliver twice after the same crash', async () => {
  const dir = scratch('crash-'), store = join(dir, 'reviewer.log');
  kill(dir, store, 'after-commit');
  kill(dir, store, 'after-receive');
  await drain(new Board(dir), to => to.startsWith('reviewer:'), { ...reviewer(store), received: () => false });
  assert.equal(copies(store), 2);
});

test('a delivery that fails stays pending for the next drain', async () => {
  const dir = scratch('crash-'), store = join(dir, 'reviewer.log');
  kill(dir, store, 'after-commit');
  const board = new Board(dir);
  const failed = await drain(board, to => to.startsWith('reviewer:'), { received: () => false, deliver: () => { throw new Error('spawn refused'); } });
  assert.equal(failed.failed.length, 1);
  assert.equal(board.pending(to => to.startsWith('reviewer:')).length, 1);
});
