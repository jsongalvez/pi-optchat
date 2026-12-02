import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Memory } from '../src/memory.ts';
import { drainAgyQueue, enqueueAgy, readAgyQueue } from '../src/import/agy-queue.ts';
import { removeDir } from './support.ts';

// Longer than a summary line, so each one needs the (failing) compactor.
const step = (i: number, kind: 'user' | 'reply', short: string, text = `${short} ${'x'.repeat(600)}`) => JSON.stringify(kind === 'user'
  ? { step_index: i, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: `2026-12-02T10:0${i}:00Z`, content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` }
  : { step_index: i, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: `2026-12-02T10:0${i}:00Z`, content: text }) + '\n';

// Protects the memory log's integrity: each queued agy message lands exactly once (never lost, never twice), and the queue
// empties even while summaries fail (a compactor that was removed left handled items queued forever).
test('draining the agy queue adds each message once and clears handled items even when summaries fail', async () => {
  const root = mkdtempSync(join(tmpdir(), 'optchat-agy-queue-'));
  const memory = new Memory(join(root, 'memory'), () => Promise.reject(new Error('compactor gone')), () => {}, undefined, 8, 3_600_000);
  try {
    const file = join(root, 'transcript_full.jsonl');
    writeFileSync(file, step(0, 'user', 'first question') + step(1, 'reply', 'first answer'));
    mkdirSync(join(root, 'not-a-file'));
    enqueueAgy(root, { id: 'conv-1', file, title: 'Fixture', queuedAt: 'a' });
    enqueueAgy(root, { id: 'gone', file: join(root, 'missing.jsonl'), queuedAt: 'a' });
    enqueueAgy(root, { id: 'broken', file: join(root, 'not-a-file'), queuedAt: 'a' });
    const first = await drainAgyQueue(root, memory);
    assert.deepEqual(first, { conversations: 2, added: 3, failed: 1 }); // A note, then the two messages.
    assert.deepEqual(memory.root.map(m => m.kind), ['note', 'user', 'talk']);
    assert.deepEqual(readAgyQueue(root).map(x => x.id), ['broken']); // Unreadable stays for a retry; a missing file is dropped.

    appendFileSync(file, step(2, 'user', 'second question') + step(3, 'reply', 'second answer'));
    enqueueAgy(root, { id: 'conv-1', file, title: 'Fixture', queuedAt: 'b' });
    const [again, twice] = await Promise.all([drainAgyQueue(root, memory), drainAgyQueue(root, memory)]);
    assert.equal(again.added + twice.added, 2); // Only the new turn, no second note, even with two drains at once.
    assert.equal(await drainAgyQueue(root, memory).then(d => d.added), 0);
    const receipts = memory.root.map(m => m.receipt);
    assert.equal(new Set(receipts).size, receipts.length);
    assert.equal(memory.root.length, 5);
    assert.equal(memory.pending, 4); // Only the short note has its line (no compactor needed), yet the queue holds only the unreadable item.
    assert.deepEqual(readAgyQueue(root).map(x => x.id), ['broken']);
  } finally { await memory.close(); removeDir(root); }
});
