/** Receiving board deliveries: one durable item per obligation is already on the board (persisted before anyone acts); a
 * recipient takes each one, keeps it in its own durable store, then the board records it received. After a crash between those
 * steps, the recipient's store is asked first, so an item it already holds is acknowledged, not delivered again (idempotent
 * receive). A model call whose answer was lost stays uncertain: this guarantees the item is delivered, not that it was read. */
import type { Board } from './board.ts';
import type { Delivery, Recipient } from './types.ts';

export interface Receiver {
  /** Whether the recipient's own durable store already holds this delivery ID. */
  received(id: string): boolean;
  /** Keeps the delivery in the recipient's durable store (it must be there when this resolves), or throws to leave it pending. */
  deliver(delivery: Delivery): Promise<void> | void;
}
export interface DrainResult { delivered: string[]; alreadyHeld: string[]; failed: { id: string; error: string }[] }

/** Delivers every pending item that 'match' picks, oldest first. One drain per board at a time (serialize callers). */
export async function drain(board: Board, match: (to: Recipient) => boolean, receiver: Receiver): Promise<DrainResult> {
  const result: DrainResult = { delivered: [], alreadyHeld: [], failed: [] };
  for (const item of board.pending(match)) {
    if (board.state.acked.has(item.id)) continue;
    if (receiver.received(item.id)) { board.ack(item.id); result.alreadyHeld.push(item.id); continue; }
    try { await receiver.deliver(item); }
    catch (error) { result.failed.push({ id: item.id, error: error instanceof Error ? error.message : String(error) }); continue; }
    board.ack(item.id); result.delivered.push(item.id);
  }
  return result;
}
/** The tag a delivery carries in the text a recipient keeps, so 'received' can find it there. */
export const deliveryTag = (id: string) => `[delivery ${id}]`;
/** Serializes async work per key (one drain per recipient group at a time). */
export class Serial {
  private tail = Promise.resolve();
  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work, work);
    this.tail = next.then(() => {}, () => {});
    return next;
  }
}
