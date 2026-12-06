// Protects quota and the owner's authority (retrospective 2026-12-05 AM-1): replays the owner's P2 sequence through the real dispatch
// points (spawn, the board's authorize/task/start, a new Pathfinder run file). Analysis and permitted formulation start; a build or a
// Pathfinder scout does not start before its own approval; a later stop reaches work not yet sent; the board gets no task the owner
// did not give. Ordinary free work with no hold passes untouched.
import { test } from 'node:test';
import { scratch } from './scratch.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Children } from '../src/agents.ts';
import { holds } from '../src/owner-hold.ts';
import { Memory } from '../src/memory.ts';
import { emptyUsage } from '../src/usage.ts';
import { Swarm } from '../src/board/swarm.ts';
import { leadTool } from '../src/board/tools.ts';
import { leadToolCall } from '../src/pathfinder.ts';

process.env.PI_CODING_AGENT_DIR = scratch('optchat-agent-hold-');
const model = { id: 'child', name: 'child', reasoning: false, input: ['text' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 };
type Step = { owner?: string; spawn?: { task: string; phase?: 'analysis' | 'formulate' | 'research' | 'scout' | 'build' }; board?: 'task' | 'start' | 'hold' | 'go';
  leadWrite?: string; expect?: 'start' | 'refused' | 'ok'; approval?: string; why?: string; words?: string; id?: string; task?: string; auth?: string; goal?: string; brief?: string };
const fixture = JSON.parse(readFileSync(new URL('./fixtures/owner-holds-p2.json', import.meta.url), 'utf8')) as { steps: Step[]; contrast: Step[] };

async function setup() {
  const dir = scratch('owner-hold-');
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', { baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions', models: [model],
    streamSimple: m => {
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], api: m.api, model: m.id, provider: m.provider, timestamp: Date.now(), usage: emptyUsage(), stopReason: 'stop' };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    } });
  const memory = new Memory(join(dir, 'profile'), async input => input.source.slice(0, 100), () => {});
  let swarm!: Swarm;
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'off' }), () => '', async () => {}, () => {},
    join(dir, 'profile'), { settings: () => ({ subagentLevels: 1, maxAgents: 16 }), createSession: options => createAgentSession({ ...options, modelRuntime: runtime }),
      board: { tools: (b, id, cwd) => swarm.hooks.tools(b, id, cwd), report: (i, t) => swarm.hooks.report(i, t), message: (i, t) => swarm.hooks.message(i, t) } });
  swarm = new Swarm({ profileDirectory: join(dir, 'profile'), children: () => children, lead: async () => {}, userSaid: w => children.gate.userSaid(w),
    compress: async input => input.source.slice(0, 100), cwd: () => dir, relayModel: () => ({}), warn: () => {} });
  const tool = leadTool(() => swarm) as unknown as { execute: (id: string, a: unknown) => Promise<{ content: { text: string }[] }> };
  return { dir, memory, children, swarm, lead: async (a: Record<string, unknown>) => (await tool.execute('x', a)).content[0].text };
}

/** Plays the steps in order; each dispatch must start or be refused as the fixture says. */
async function replay(steps: Step[]) {
  const s = await setup();
  for (const [n, step] of steps.entries()) {
    const label = `step ${n}: ${JSON.stringify(step.spawn ?? step.board ?? step.leadWrite)} (${step.why ?? ''})`;
    if (step.owner) { s.memory.append('user', step.owner); continue; }
    if (step.spawn) {
      const run = s.children.spawn([step.spawn], s.dir);
      if (step.expect === 'refused') { await assert.rejects(run, /Refused: the owner held/, label); continue; }
      const [id] = await run;
      const info = s.children.history.records.get(id);
      assert.ok(info, label);
      if (step.approval) assert.ok(info.authority?.some(a => a.approval.includes(step.approval!.slice(0, 40))), `${label}: carries its owner-message reference`);
      continue;
    }
    if (step.leadWrite) {
      const verdict = leadToolCall('write', { path: join(s.dir, step.leadWrite), content: '# Run\n' }, s.dir, s.children.gate, [], () => undefined, () => {});
      assert.equal(verdict?.block, step.expect === 'refused', label);
      continue;
    }
    const act = step.board === 'start' ? s.swarm.startWorker(step.task!, step.brief!, {})
      : s.lead(step.board === 'hold' || step.board === 'go' ? { action: step.board, words: step.words }
        : { action: 'task', task: step.task, words: step.words ?? step.owner, goal: step.goal, title: step.task });
    // The lead's tool answers a refusal as its text; the orchestrator's start throws it.
    const said = await act.catch((e: Error) => `Refused: ${e.message}`);
    if (step.expect === 'refused') assert.match(said, /^Refused:.*\b(hold|held)\b/, label); else assert.doesNotMatch(said, /^Refused/, label);
  }
  return s;
}

test('P2 sequence: free work runs, build and scout wait for their own go, a later stop reaches unsent work, no invented board task', async () => {
  const s = await replay(fixture.steps);
  // The queued board task held by the later stop never got a worker: nothing was claimed or spent for it.
  const tasks = s.swarm.opened!.state.tasks;
  assert.equal(tasks.get('t1')?.attempts.length, 0);
  assert.equal(tasks.has('t2'), false, 'no invented task');
  assert.equal(tasks.has('t3'), true, "the owner's own task is on the board");
});

test('no hold, no gate: ordinary free work starts', async () => { await replay(fixture.contrast); });

test('a scoped preservation constraint plus a fix request does not hold build', async () => {
  const owner = "keep the summarizer don't change it. make it retry properly";
  assert.equal(holds(owner).has('build'), false, 'a narrow constraint on the fix is not a session-wide build hold');
  await replay([
    { owner },
    { spawn: { task: 'Build the summarizer retry fix: make it retry properly.', phase: 'build' }, expect: 'start',
      why: 'the owner asked for a narrow fix, not a session-wide build hold' },
  ]);
});

test("a scoped 'don't touch' constraint plus a fix request does not hold build", async () => {
  const owner = "don't touch the model, fix the retry bug";
  assert.equal(holds(owner).has('build'), false, 'a narrow constraint on the fix is not a session-wide build hold');
  await replay([
    { owner },
    { spawn: { task: 'Build the retry bug fix in the model wrapper.', phase: 'build' }, expect: 'start',
      why: 'the owner asked for a narrow fix, not a session-wide build hold' },
  ]);
});
