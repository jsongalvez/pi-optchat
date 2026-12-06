/** The swarm board's record types. The board is one append-only journal written only by OptChat code (never by model text);
 * every state below is derived by replaying it (reduce.ts). Who acts is fixed by the tool binding that calls the board, not by
 * anything a model writes. */

/** Who acts. `worker:` and `reviewer:` carry `<task>#<attempt>`; a worker's identity comes from the tool set it was started with. */
export type Actor = 'owner' | 'lead' | 'orchestrator' | 'system' | `worker:${string}` | `reviewer:${string}`;
/** Where a delivery goes. `reviewer:<task>` is woken by spawning a fresh reviewer; `worker:<task>#<n>` is a live attempt. */
export type Recipient = 'lead' | 'orchestrator' | 'owner' | `reviewer:${string}` | `worker:${string}`;

/** Old journals only: numbered authorizations are gone. A task now carries the owner's words (Task.words); the old records are
 * replayed from board.jsonl (append-only, nothing lost) and closed once on load. */
export const OPERATIONS = ['research', 'build', 'push', 'plan'] as const;
export type Operation = typeof OPERATIONS[number];
export const AUTH_STATES = ['active', 'held', 'cancelled', 'superseded', 'closed'] as const;
export type AuthState = typeof AUTH_STATES[number];
/** The owner's approval, recorded once: `words` and `scope` never change; only `state` moves. */
export interface Authorization {
  id: string; words: string; scope: string; operations: Operation[]; policy: string; at: string; state: AuthState; supersededBy?: string;
}

/** A task's closed state set. `sent_back` waits for a new attempt; `blocked` carries a named reason; `accepted` and `cancelled` are final. */
export const TASK_STATES = ['queued', 'claimed', 'submitted', 'reviewed', 'accepted', 'sent_back', 'blocked', 'cancelled'] as const;
export type TaskState = typeof TASK_STATES[number];
export const BLOCK_REASONS = ['quota', 'disk', 'spend_cap', 'meter_unreadable', 'owner', 'dependency', 'integration'] as const;
export type BlockReason = typeof BLOCK_REASONS[number];
/** An attempt's closed state set. `paused`: waiting for its service's 5-hour meter to reset (the board resumes it); `silent`: no progress past its timer (not "hung": nobody can tell). `fenced`: superseded or
 * expired; anything it submits later is refused, its artifacts kept. */
export const ATTEMPT_STATES = ['running', 'silent', 'paused', 'finished', 'failed', 'fenced'] as const;
export type AttemptState = typeof ATTEMPT_STATES[number];

/** What `submitted` needs. A commit must differ from its base; a file is frozen by its hash; no-change is a typed verdict with a reason. */
export type Evidence =
  | { kind: 'commit'; repo: string; base: string; sha: string; files: string[] }
  | { kind: 'file'; path: string; sha256: string; bytes: number }
  | { kind: 'no_change'; reason: string };

/** The model a fresh run starts on. */
export interface RunSpec { model?: string; thinking?: string }
/** A repository a writer works in: cloned per attempt from `branch` (the board picks the base commit at claim). */
export interface RepoSpec { path: string; branch: string; remote?: string }

export interface Attempt {
  n: number; state: AttemptState; started: string; progress: string;
  /** The Children run doing it, once started. */
  run?: string; base?: string; clone?: string;
  /** Set while paused: the service whose 5h meter is near its limit (or the opencode free limit), since when, and, for a free-limit pause, when the board probes again (`until`). */
  pause?: { service: string; note: string; since: string; until?: string };
}
export interface Review { verdict: 'pass' | 'send_back'; reason: string; by: Actor; at: string }
export interface Task {
  id: string; title: string; goal: string; createdBy: Actor;
  /** The owner's exact words that asked for this work (provenance only; nothing checks it later). `auth`: old journals only. */
  words?: string; auth?: string;
  /** The reviewer the board wakes on submission, fresh per submission. */
  reviewer: RunSpec & { context?: 'files' | 'none' };
  worker: RunSpec;
  deps: string[]; owned: string[]; derived: string[]; skill?: string; repo?: RepoSpec;
  /** Per-task spend cap in normalized public API dollars (cost.ts); unset: only the swarm cap applies. */
  capUsd?: number;
  state: TaskState; attempts: Attempt[]; evidence?: Evidence; review?: Review;
  blocked?: { reason: BlockReason; note: string; from: TaskState };
  /** Set by integration (slice 3): the commit that landed. */
  landed?: string;
  /** Why landing was recorded without a merge (the work was already on the target), when recorded. */
  landedReason?: string;
}

/** One durable obligation: written in the same journal line as the transition that creates it, acknowledged by its recipient
 * once received (persisted on the recipient's side). Its ID is the delivery ID a recipient dedupes by. */
export interface Delivery { id: string; to: Recipient; kind: DeliveryKind; task?: string; text: string; from: Actor }
export const DELIVERY_KINDS = ['review', 'reviewed', 'sent_back', 'exception', 'question', 'answer', 'escalation', 'todo', 'ready', 'done'] as const;
export type DeliveryKind = typeof DELIVERY_KINDS[number];

/** One open sideways question: from one live attempt to another, with a deadline. */
export interface Question { id: string; from: Actor; to: Actor; task: string; text: string; deadline: string; answered?: boolean; expired?: boolean }

export interface BoardState {
  seq: number;
  /** Old records from before authorizations were dropped; all closed on load. */
  auths: Map<string, Authorization>;
  /** The owner's explicit stop, recorded by the lead; lifted only by an explicit go. While set nothing new is created or started. */
  hold?: { words: string; at: string };
  tasks: Map<string, Task>;
  /** Every delivery ever made, in order; `acked` holds the received ones. */
  deliveries: Map<string, Delivery & { at: string }>;
  acked: Set<string>;
  questions: Map<string, Question>;
  /** Owner to-dos still open, by delivery ID; resolved ones leave. */
  todos: Map<string, { text: string; at: string; task?: string }>;
}
export const emptyState = (): BoardState => ({ seq: 0, auths: new Map(), tasks: new Map(), deliveries: new Map(), acked: new Set(), questions: new Map(), todos: new Map() });
