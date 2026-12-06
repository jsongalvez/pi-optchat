// The owner's holds, sensed at dispatch from his own messages (retrospective 2026-12-05 AM-1). Work in a phase the owner held
// ("don't build, just analyze", "don't start the pathfind", "stop", "let me give it a task") does not start until a later owner
// message approves that phase; the approving message is the work's owner-message reference. Everything else passes untouched:
// with no hold there is no gate, and analysis, formulation and research are never held by a build or scout hold. Checked when
// work is sent (spawn, a board worker's start, a board task's creation, a new Pathfinder run file), so a later stop reaches
// every piece of work not yet sent. Pure: callers pass the owner's messages in order.

/** A phase that needs the owner's approval once he has held it. Analysis, formulation and research have none. */
export const GATED = ['build', 'scout'] as const;
export type Gated = typeof GATED[number];
/** `task`: the lead may not pick a board task himself ("let me give it a task"); `all`: a bare stop. */
export type Scope = Gated | 'task' | 'all';
export interface OwnerMessage { i: number; text: string }
/** Which hold the work met and which later owner message lifted it: the reference the work carries. */
export interface Authority { phase: Scope; hold: string; approval: string }

const clean = (text: string) => text.toLowerCase().replace(/[’`]/g, "'").replace(/\bdo not\b|\bdon't\b/g, 'dont').replace(/\bcan ?not\b|\bcan't\b/g, 'cant');
const tokens = (text: string) => text.split(/[^a-z0-9'-]+/).filter(Boolean);
/** Within one edit of the word, for words of five letters or more: the owner types fast ("buolds"). */
function near(token: string, word: string) {
  if (token === word) return true;
  if (word.length < 5 || Math.abs(token.length - word.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < token.length && j < word.length) {
    if (token[i] === word[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (token.length > word.length) i++; else if (token.length < word.length) j++; else { i++; j++; }
  }
  return edits + (token.length - i) + (word.length - j) <= 1;
}
const BUILD = ['build', 'builds', 'building', 'implement', 'implementing', 'commit', 'commits', 'push', 'code', 'coding', 'change', 'changes',
  'edit', 'edits', 'touch', 'trim', 'modify', 'refactor', 'merge', 'land'];
/** The build words that name one object ("don't change it", "don't touch the model"), not the phase itself. */
const SCOPED = new Set(['change', 'changes', 'edit', 'edits', 'touch', 'modify']);
/** A positive request to change something ("fix ...", "make it retry", "implement ..."). */
const ASKS = new Set(['fix', 'fixes', 'fixing', 'make', 'makes', 'making', 'add', 'adds', 'adding', 'implement', 'implements',
  'implementing', 'update', 'updates', 'updating', 'change', 'changes', 'edit', 'edits', 'write', 'rewrite', 'repair', 'correct',
  'apply', 'patch', 'improve', 'adjust', 'refactor', 'retry', 'retries', 'handle', 'support', 'build', 'builds', 'commit', 'commits', 'push']);
const SCOUT = ['pathfind', 'pathfinding', 'pathfinder', 'scout', 'scouts', 'field-map', 'fieldmap'];
const WORDS: Record<Gated, string[]> = { build: BUILD, scout: SCOUT };
const names = (text: string, phase: Gated) => tokens(clean(text)).some(t => WORDS[phase].some(w => near(t, w)));
const NEGATORS = new Set(['dont', 'never', 'stop', 'quit', 'cease']);

/** Whether the message asks for a change of its own, not negated: "make it retry properly", "fix the retry bug". */
function asks(text: string) {
  return text.split(/[.;,!?\n]+/).some(clause => {
    const w = tokens(clause);
    return w.some((x, k) => ASKS.has(x) && !w.slice(Math.max(0, k - 2), k).some(y => NEGATORS.has(y) || y === 'not' || y === 'no' || y === 'without'));
  });
}

/** The scopes an owner message holds. */
export function holds(text: string): Set<Scope> {
  const t = clean(text), words = tokens(t), out = new Set<Scope>();
  // A negator followed, within three words, by the phase's word: "dont build", "stop any ongoing builds", "dont start the pathfind".
  // A narrow preservation constraint on one object ("keep X, don't change it") paired with a positive change/fix request
  // ("make it retry properly", "fix the retry bug") says how to build, not whether to: it constrains the fix, it is not a
  // phase-wide build hold. A phase-wide word ("dont build", "stop the builds") stays a hold even beside a request.
  words.forEach((w, k) => {
    if (!NEGATORS.has(w)) return;
    for (const p of GATED) {
      const hit = words.slice(k + 1, k + 4).find(x => WORDS[p].some(v => near(x, v)));
      if (!hit) continue;
      const scoped = p === 'build' && WORDS.build.filter(v => near(hit, v)).every(v => SCOPED.has(v)) && asks(t);
      if (!scoped) out.add(p);
    }
  });
  if (/\bbefore (you|we) (make|start|do|change|build|touch|write)\b[^.!?]*\b(tell|show|ask|check with)\b/.test(t) || /\bjust (analy[sz]e|plan|look|read)\b/.test(t)
    || /\bplan first\b/.test(t) || /\bleave (the |my )?[\w-]+ alone\b/.test(t)) out.add('build');
  if (/\b(first|before)\b[^.!?]{0,30}\bpathfind/.test(t)) out.add('scout');
  if (/\blet me give (it|you|them)? ?(a |the )?(task|job)/.test(t) || /\bdont (invent|make up|pick)\b[^.!?]{0,20}\b(task|job)/.test(t)) out.add('task');
  if (!out.size && (/^\W*(no\W+)?(stop|halt|pause|hold on|hold off|freeze)\b/.test(t) || /\bstop (everything|all|now)\b/.test(t))) out.add('all');
  return out;
}
const SINGLE = /^(go|ok|okay|yes|yep|proceed|approved|lgtm)\b/, PHRASE = /\b(go ahead|do it|ship it|green light|start it|build it|run it|go for it|sounds good|the plan is good|you have my go)\b/;
/** Whether the message approves the phase: a go in a sentence with no negation, and it names that phase or no gated phase at all. */
export function approves(text: string, phase: Scope) {
  const held = holds(text);
  if (held.has(phase) || held.has('all')) return false;
  // A lone "ok"/"yes"/"go" counts only as a short sentence of its own ("yes go ahead", "go."), not as a sentence's first word.
  const go = clean(text).split(/[.!?;,\n]+/).map(s => s.trim()).some(s => ((SINGLE.test(s) && tokens(s).length <= 5) || PHRASE.test(s)) && !/\b(didnt|didn't|dont|not|never|no)\b/.test(s));
  if (!go) return false;
  const named = GATED.filter(p => names(text, p));
  return phase === 'task' || phase === 'all' || !named.length || named.includes(phase);
}

/** The gated phases a brief reads as: its own words, with any sentence cut at its first negation ("do not build" is not a build). */
export function briefPhases(task: string, declared?: string): Set<Gated> {
  const out = new Set<Gated>(GATED.filter(p => p === declared));
  const kept = task.split(/[.!?\n]+/).map(s => clean(s).split(/\b(?:dont|not|never|no|without)\b/)[0]).join('. ');
  if (/(^|\. )\s*build\b/.test(kept) || /\b(implement|refactor|git (add|commit|push)|commit (it|the|your|this)|push (it|the|to)|apply the (fix|patch)|make the (change|edit)s?|edit the (code|repo|source))\b/.test(kept)) out.add('build');
  if (/\b(pathfind\w*|field-map|scout)\b/.test(kept)) out.add('scout');
  return out;
}

const quote = (text: string) => `"${text.replace(/\s+/g, ' ').trim().slice(0, 160)}"`;
/** Whether work in these phases may start now. `extra`: the board task's own owner-message reference (its authorization's
 * words), which lifts a hold when the owner wrote it after the hold and it holds nothing of that phase itself. */
export function ownerGate(messages: readonly OwnerMessage[], phases: Iterable<Scope>, extra?: OwnerMessage): { refusal?: string; authority: Authority[] } {
  const authority: Authority[] = [];
  for (const phase of new Set<Scope>([...phases, 'all'])) {
    const hold = messages.findLast(m => { const h = holds(m.text); return h.has(phase) || h.has('all'); });
    if (!hold) continue;
    const later = messages.filter(m => m.i > hold.i);
    const lift = later.find(m => approves(m.text, phase)) ?? (extra && extra.i > hold.i && !holds(extra.text).has(phase) && !holds(extra.text).has('all') ? extra : undefined);
    if (!lift) return { refusal: `Refused: the owner held ${phase === 'all' ? 'all new work' : phase === 'task' ? 'picking board tasks for him' : `${phase} work`} (${quote(hold.text)}) and has not approved it since. Analysis and formulation still run; ask him and send this once he says go.`, authority };
    authority.push({ phase, hold: quote(hold.text), approval: quote(lift.text) });
  }
  return { authority };
}
