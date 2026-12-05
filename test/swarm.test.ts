// Guards the swarm's delivery on the real Pi path (Children sessions, a fake model transport): a submission reaches its
// reviewer and the review reaches the orchestrator with no forwarding by the lead; a dependent task starts only after its
// dependency is accepted; the lead receives no worker result, only the finished-authorization note; the relay keeps its own memory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { createAgentSession, ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Children } from '../src/agents.ts';
import { Memory } from '../src/memory.ts';
import { emptyUsage } from '../src/usage.ts';
import { textContent } from '../src/transcript.ts';
import { boardDirectory } from '../src/board/board.ts';
import { Swarm } from '../src/board/swarm.ts';
import { leadTool } from '../src/board/tools.ts';

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), 'optchat-agent-'));
const until = async (what: string, condition: () => boolean, ms = 20000) => {
  const deadline = Date.now() + ms;
  while (!condition()) { if (Date.now() > deadline) throw new Error(`Timed out: ${what}`); await new Promise(r => setTimeout(r, 20)); }
};
const model = { id: 'child', name: 'child', reasoning: false, input: ['text' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 };

/** Plays each role by what its first message says: the relay acts on its new items, a worker submits, a reviewer passes. */
function respond(context: Context, artifact: string): AssistantMessage['content'] {
  const first = textContent(context.messages.find(m => m.role === 'user')?.content), done = context.messages.at(-1)?.role === 'toolResult';
  if (done) return [{ type: 'text', text: 'Done.' }];
  const call = (name: string, args: Record<string, string>, i = 0) => ({ type: 'toolCall' as const, id: `c${Date.now()}${i}`, name, arguments: args });
  if (first.includes('You are the swarm orchestrator')) {
    const items = first.split('New on the board:')[1].split('Board now:')[0];
    const calls = [...items.matchAll(/\((ready|reviewed|exception), (t\d)\)/g)].map(([, kind, task], i) =>
      kind !== 'reviewed' ? call('board', { action: 'start', task, brief: `Do ${task}` }, i) : call('board', { action: 'accept', task }, i));
    return calls.length ? calls : [{ type: 'text', text: 'Nothing to do.' }];
  }
  if (first.includes('You are a worker on the swarm board')) return [first.includes('task t1') ? call('board_submit', { kind: 'file', path: artifact }) : call('board_submit', { kind: 'no_change', reason: 'Nothing to change.' })];
  if (first.includes('You review one submission')) return [call('board_review', { verdict: 'pass', reason: 'Meets the goal.' })];
  return [{ type: 'text', text: 'unexpected' }];
}

async function setup(failRelay = 0, { hold = false, at }: { hold?: boolean; at?: string } = {}) {
  const dir = at ?? mkdtempSync(join(tmpdir(), 'swarm-')), artifact = join(dir, 'report.md');
  writeFileSync(artifact, '# Findings\n');
  mkdirSync(boardDirectory(join(dir, 'profile')), { recursive: true });
  writeFileSync(join(boardDirectory(join(dir, 'profile')), 'settings.json'), JSON.stringify({ worker: { model: 'optchat-test/child', thinking: 'off' }, reviewer: { model: 'optchat-test/child', thinking: 'off' } }));
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  const roles: string[] = [];
  runtime.registerProvider('optchat-test', { baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions', models: [model],
    streamSimple: (m, context: Context, options) => {
      const stream = createAssistantMessageEventStream(), first = textContent(context.messages.find(x => x.role === 'user')?.content);
      if (first.includes('You are the swarm orchestrator') && failRelay > 0) {
        failRelay--;
        const failed: AssistantMessage = { role: 'assistant', content: [], api: m.api, model: m.id, provider: m.provider, timestamp: Date.now(), usage: emptyUsage(), stopReason: 'error', errorMessage: 'usage limit' };
        queueMicrotask(() => { stream.push({ type: 'error', reason: 'error', error: failed }); stream.end(); });
        return stream;
      }
      if (hold && first.includes('You are a worker') && !context.messages.some(x => x.role === 'toolResult')) {
        // Holds the worker's first request until Pi closes, as a long model call would.
        const message: AssistantMessage = { role: 'assistant', content: [], api: m.api, model: m.id, provider: m.provider, timestamp: Date.now(), usage: emptyUsage(), stopReason: 'aborted' };
        stream.push({ type: 'start', partial: message });
        options?.signal?.addEventListener('abort', () => { stream.push({ type: 'error', reason: 'aborted', error: message }); stream.end(); }, { once: true });
        return stream;
      }
      const content = respond(context, artifact);
      if (context.messages.at(-1)?.role === 'user') roles.push(first.includes('orchestrator') ? 'relay' : first.includes('You review') ? 'reviewer' : 'worker');
      const message: AssistantMessage = { role: 'assistant', content, api: m.api, model: m.id, provider: m.provider, timestamp: Date.now(), usage: emptyUsage(),
        stopReason: content.some(c => c.type === 'toolCall') ? 'toolUse' : 'stop' };
      queueMicrotask(() => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message }); stream.end(); });
      return stream;
    } });
  const memory = new Memory(join(dir, 'profile'), async input => input.source.slice(0, 100), () => {});
  memory.append('user', 'Owner: run the two findings tasks, then stop.');
  const lead: string[] = [], warnings: string[] = [];
  let swarm!: Swarm;
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'off' }), () => '', async text => { lead.push(text); }, w => warnings.push(w),
    join(dir, 'profile'), { settings: () => ({ subagentLevels: 1, maxAgents: 8 }), createSession: options => createAgentSession({ ...options, modelRuntime: runtime }),
      board: { tools: (b, id, cwd) => swarm.hooks.tools(b, id, cwd), report: (i, t) => swarm.hooks.report(i, t), message: (i, t) => swarm.hooks.message(i, t) } });
  swarm = new Swarm({ profileDirectory: join(dir, 'profile'), children: () => children, lead: async text => { lead.push(text); }, userSaid: w => children.gate.userSaid(w),
    compress: async input => input.source.slice(0, 100), cwd: () => dir, relayModel: () => ({}), warn: w => warnings.push(w) });
  const tool = leadTool(() => swarm) as unknown as { execute: (id: string, a: unknown) => Promise<{ content: { text: string }[] }> };
  const call = async (a: Record<string, unknown>) => (await tool.execute('x', a)).content[0].text;
  return { dir, swarm, children, memory, lead, warnings, roles, call, runtime };
}

test('two dependent tasks run end to end through relay, workers and reviewers; the lead hears only that the work is done', async () => {
  const { swarm, children, memory, lead, warnings, roles, call } = await setup();
  assert.match(await call({ action: 'authorize', words: 'run every task you like', scope: 'findings', operations: 'research' }), /Refused: words must be/);
  assert.match(await call({ action: 'authorize', words: 'run the two findings tasks, then stop', scope: 'findings', operations: 'research', auth: 'a1' }), /Recorded/);
  await call({ action: 'task', auth: 'a1', task: 't1', title: 'Findings', goal: 'A findings report' });
  await call({ action: 'task', auth: 'a1', task: 't2', title: 'Follow-up', goal: 'Check t1', deps: 't1' });
  const board = swarm.open();
  await until('both tasks accepted', () => ['t1', 't2'].every(t => board.state.tasks.get(t)?.state === 'accepted'));
  await until('lead told once', () => lead.length > 0);
  await until('runs settle', () => !children.active);
  assert.deepEqual(lead.length, 1, `the lead got only the done note: ${lead.join(' | ')}`);
  assert.match(lead[0], /no open work: 2 accepted/);
  const t1 = board.state.tasks.get('t1')!;
  assert.equal(t1.evidence?.kind, 'file');
  assert.equal(t1.attempts[0].state, 'finished');
  // The second task started only after the first was accepted: its worker's claim follows t1's accept in the journal.
  const events = board.state.seq, order = (await import('node:fs')).readFileSync(board.file, 'utf8').trim().split('\n').map(l => JSON.parse(l).cmd);
  assert.ok(order.findIndex(c => c.type === 'accept' && c.task === 't1') < order.findIndex(c => c.type === 'claim' && c.task === 't2'), `order over ${events} events`);
  const reviewers = [...children.history.records.values()].filter(r => r.board?.role === 'reviewer');
  assert.equal(reviewers.length, 2); assert.ok(reviewers.every(r => r.context === 'none' && r.memory === 'none'), 'reviewers are blind and fresh');
  assert.equal(board.pending().length, 0, 'every delivery received');
  const relayMemory = new Memory(join(swarm.dir, 'relay'), async input => input.source.slice(0, 100), () => {});
  assert.ok(relayMemory.root.filter(e => e.receipt).length >= 3, 'the relay kept its deliveries in its own memory');
  await relayMemory.close();
  assert.ok(roles.includes('relay') && roles.includes('reviewer'));
  await children.close(); await swarm.close(); await memory.close();
  assert.deepEqual(warnings.filter(w => !/Background/.test(w)), []);
});

test('a failed orchestrator run loses nothing: its items wait in its memory for the next wake', async () => {
  const { swarm, children, memory, lead, warnings, call } = await setup(1);
  await call({ action: 'authorize', words: 'run the two findings tasks', scope: 'findings', operations: 'research', auth: 'a1' });
  await call({ action: 'task', auth: 'a1', task: 't1', title: 'Findings', goal: 'A findings report' });
  const board = swarm.open();
  await until('the first relay run fails', () => warnings.some(w => /orchestrator run .* ended failed/.test(w)));
  await until('runs settle', () => !children.active);
  assert.equal(board.state.tasks.get('t1')!.state, 'queued');
  assert.equal(board.pending().length, 0, 'the item left the board only into the relay\'s memory');
  swarm.kick(); // The watchdog's periodic kick, or any later board change.
  await until('t1 accepted after the retry', () => board.state.tasks.get('t1')?.state === 'accepted');
  await until('lead told', () => lead.length > 0);
  await until('runs settle', () => !children.active);
  await children.close(); await swarm.close(); await memory.close();
});

test('after Pi closes mid-attempt, a new Pi on the same profile ends the cut attempt and runs the task to the end', async () => {
  const first = await setup(0, { hold: true });
  await first.call({ action: 'authorize', words: 'run the two findings tasks', scope: 'findings', operations: 'research', auth: 'a1' });
  await first.call({ action: 'task', auth: 'a1', task: 't1', title: 'Findings', goal: 'A findings report' });
  const before = first.swarm.open();
  await until('the worker is running', () => before.state.tasks.get('t1')?.attempts[0]?.run !== undefined && first.children.working.some(r => r.board?.role === 'worker'));
  await first.children.close(); await first.swarm.close(); await first.memory.close();
  // A new Pi: same profile directory, nothing resumed (a headless start), so the attempt's run is gone.
  const second = await setup(0, { at: first.dir });
  second.swarm.recover();
  const did = second.swarm.watchdog().tick();
  assert.ok(did.includes('ended t1#1'), did.join(', '));
  const board = second.swarm.open();
  await until('t1 accepted on a second attempt', () => board.state.tasks.get('t1')?.state === 'accepted');
  assert.equal(board.state.tasks.get('t1')!.attempts.length, 2);
  await until('runs settle', () => !second.children.active);
  await second.children.close(); await second.swarm.close(); await second.memory.close();
});
