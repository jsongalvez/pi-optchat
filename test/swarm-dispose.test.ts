// Guards Pi's survival: a late opencode end from an old (disposed) swarm must neither touch the board nor throw out of a stale-context warn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Swarm } from '../src/board/swarm.ts';

const make = (warn: (t: string) => void) => new Swarm({ profileDirectory: mkdtempSync(join(tmpdir(), 'swarm-dispose-')), warn, lead: () => { throw new Error('stale'); } } as never);
const call = (s: Swarm, done: Promise<unknown>) => (s as unknown as { watchOpencode(d: Promise<unknown>, t: string, n: number, name: string, m: string): void }).watchOpencode(done, 't', 1, 'oc-t#1', 'm');

test('a throwing warn gives no unhandled rejection; a disposed swarm ignores a late opencode end', async () => {
  const unhandled: unknown[] = [], on = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', on);
  const warned: string[] = [];
  const live = make(t => { warned.push(t); throw new Error('extension ctx is stale'); });
  call(live, Promise.reject(new Error('boom')));
  const old = make(t => warned.push(t));
  await old.close();
  call(old, Promise.resolve({ code: 0, out: '' }));
  call(old, Promise.reject(new Error('late')));
  await new Promise(r => setTimeout(r, 50));
  process.off('unhandledRejection', on);
  assert.deepEqual(unhandled, []);
  assert.equal(warned.length, 1);
});
