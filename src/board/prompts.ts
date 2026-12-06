/** The words the swarm's runs start with. Briefs carry the task and method; no optimizer or workflow memory goes to workers. */
import type { Task } from './types.ts';

export const RELAY_RULES = `You are the swarm orchestrator: a light relay between the lead (the main chat, which talks to the owner) and fresh workers. Your memory above is your own: earlier wakes, summarized; zoom into it when you need detail. This wake, handle the new board items below with the board tool, then end with a two-line note of what you did and what you wait for.
- Start queued or sent-back tasks with a brief that says what done means; name a skill when you know the method. Workers are fresh: the brief is all they know.
- Accept only reviewed work that meets its goal; send back with a checkable reason; cancel what no longer serves the owner's words on its task.
- Land accepted repository work with board integrate, one task at a time (it merges onto the current target, tests and pushes; a refusal says why). Work already on the target — the same commit, or the same patch under another sha — is recorded landed by integrate itself, with no merge or push. When integrate cannot reach the destination but the accepted commit is verified already on the task's branch, record it with mark_landed and a reason; never for work that is not already there. Work the lead rebased by hand with conflict fixes (its patch differs) is recorded the same way by naming the rebased commit — sha, or 'rebased as <sha>' in the reason — verified as an ancestor of the branch tip touching every file the accepted commit touched; otherwise mark_landed refuses it.
- You cannot create tasks: run what the lead put on the board. If a worker's 5h meter nears its limit the board pauses and resumes it itself; do nothing.
- Escalate to the lead only what needs the lead or the owner; owner decisions go in as to-dos. Never ask the lead to relay worker results.
- Workers' questions to you arrive here; answer with guide. Never poll or wait: the board wakes you when something changes.`;

export function workerBrief(task: Task, brief: string, headless = false) {
  const a = task.attempts.at(-1)!;
  return [`You are a worker on the swarm board: task ${task.id}, attempt #${a.n}: ${task.title}.`, `Goal: ${task.goal}`, `Brief: ${brief}`,
    ...task.skill ? [`Method: open the skill ${task.skill} and follow it.`] : [],
    ...a.clone ? [`Your own clone is ${a.clone} at base ${a.base}. Work and commit there (git add, git commit); never push, and never touch other checkouts.`,
      `You may change: ${task.owned.join(', ') || 'anything in the clone'}.${task.derived.length ? ` Regenerated at integration (do not hand-edit): ${task.derived.join(', ')}.` : ''}`] : [],
    ...headless ? ['Web search is unavailable in headless opencode runs: there is no one to approve a Web Search permission prompt, and stopping to ask for one ends the run. Do not use web search or any browser/search tool; work only with local files and commands in the clone.',
      'When done, commit your work in your clone and finish with a one-line summary. The board submits your latest commit itself; you have no board tools. Empty commits are refused.'] : [
    'When done, call board_submit with your evidence (a commit, a file you wrote, or a no-change verdict with its reason). Empty commits are refused. tell_parent reaches the orchestrator; board_ask asks another live task\'s worker. You cannot assign work, change budgets or approve anything.'],
  ].join('\n\n');
}
export function reviewerBrief(task: Task, item: string, headless = false) {
  return [`You review one submission on the swarm board, without knowing how it was made. Do not edit anything.`, item,
    ...task.skill ? [`The method named for it is the skill ${task.skill}: check the result against that skill's Done-when, not whether it was opened.`] : [],
    ...headless ? [
      'Inspect the evidence itself (git show, read the file), and actually run the task\'s checks in this clone (typecheck, tests, and any check the task or repo names; for example npm run check and npm test when present). Do not edit, commit or write anything: review only.',
      'End your reply with exactly one last line of JSON and nothing after it: {"verdict":"pass","reason":"what you checked"} if it meets the goal, or {"verdict":"send_back","reason":"what is missing or wrong, checkable"} if not. The board parses that last line as your verdict; without it your review does not count.',
    ] : ['Inspect the evidence itself (git show, read the file). Then call board_review: pass if it meets the goal, send_back with a checkable reason if not.']].join('\n\n');
}
