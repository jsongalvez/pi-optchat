// Protects quota and summaries: a transient provider reply is retried with bounded waits, and a hard error is not asked again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRetryableAssistantError, type AssistantMessage } from '@earendil-works/pi-ai';
import { retryTransient, RETRY_BUDGET_MS } from '../src/core/compactor.ts';
import { emptyUsage } from '../src/usage.ts';

const reply = (stopReason: AssistantMessage['stopReason'], errorMessage?: string): AssistantMessage => ({ role: 'assistant', content: [], api: 'anthropic-messages',
  provider: 'p', model: 'm', timestamp: 0, stopReason, errorMessage, usage: emptyUsage() });
const E429 = '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed the rate limit"}}';
async function run(replies: AssistantMessage[], delays?: readonly number[]) {
  const waits: number[] = [], seen: AssistantMessage[] = [];
  const out = await retryTransient(async () => replies.shift()!, r => seen.push(r), isRetryableAssistantError, delays, undefined,
    { sleep: async ms => { waits.push(ms); }, random: () => 0 });
  return { out, waits, seen };
}

test('a 429 is retried with 5s, 15s, 45s waits, then succeeds; every reply is reported', async () => {
  const ok = reply('stop');
  const { out, waits, seen } = await run([reply('error', E429), reply('error', '529 overloaded_error'), reply('error', '503 service unavailable'), ok]);
  assert.equal(out, ok);
  assert.deepEqual(waits, [5000, 15000, 45000]);
  assert.equal(seen.length, 4);
});

test('jitter only lengthens a wait', async () => {
  const waits: number[] = [];
  await retryTransient(async () => reply('error', E429), () => {}, isRetryableAssistantError, undefined, undefined, { sleep: async ms => { waits.push(ms); }, random: () => 1 });
  assert.deepEqual(waits, [6250, 18750, 56250]);
});

test('a retry-after in the reply is honored when longer than the schedule', async () => {
  const { waits } = await run([reply('error', '429 rate limit, retry-after: 30'), reply('error', 'rate limit, please retry in 2s'), reply('stop')]);
  assert.deepEqual(waits, [30000, 15000]);
});

test('a retry-after beyond the remaining budget stops retrying', async () => {
  const hard = reply('error', `429 rate limit, retry-after: ${RETRY_BUDGET_MS / 1000 + 1}`);
  const { out, waits } = await run([hard, reply('stop')]);
  assert.equal(out, hard);
  assert.deepEqual(waits, []);
  const second = await run([reply('error', E429), reply('error', '429 retry after 118')]);
  assert.deepEqual(second.waits, [5000]);
});

test('exhausted retries return the last error', async () => {
  const last = reply('error', E429);
  const { out, waits } = await run([reply('error', E429), reply('error', E429), reply('error', E429), last, reply('stop')]);
  assert.equal(out, last);
  assert.equal(waits.length, 3);
});

test('a non-retryable error, an abort and a quota 429 return at once', async () => {
  for (const r of [reply('error', '400 invalid_request_error: prompt is too long'), reply('aborted'), reply('error', '429 insufficient_quota')]) {
    const { out, waits, seen } = await run([r, reply('stop')]);
    assert.equal(out, r);
    assert.deepEqual(waits, []);
    assert.equal(seen.length, 1);
  }
});
