/**
 * Pages of a ranked search (VM-2498). A full-text rank counts every indexed entry of the master, so one saved between two
 * pages moves the ranks of all others: a rank is no key to page on. The first page therefore fixes the order of its hits
 * (their ids, kept in memory) and the cursor names that order and a position in it; the pages after it are cut from it,
 * without the hits that no longer match. A cursor whose order is gone (a master restart, {@link KEPT_ORDERS} newer
 * searches) goes on behind its last hit in today's order.
 */
import { randomBytes } from 'node:crypto';
import type { Principal } from '../auth/routes.js';
import { HttpError } from '../errors.js';
import { decodeCursor, defaultLimit, encodeCursor, type ListQueryInput, type Page } from './list.js';

/** Orders kept, the least recently used one dropped first; only searches with more than one page keep one. */
const KEPT_ORDERS = 200;

export class RankedPages {
  private readonly orders = new Map<string, readonly string[]>();

  constructor(private readonly keep = KEPT_ORDERS) {}

  /** One page of `hits` (all of the search's hits now, best first). */
  page<T>(
    hits: readonly T[],
    query: Pick<ListQueryInput, 'limit' | 'cursor'>,
    principal: Principal | null,
    of: { id: (hit: T) => string; rank: (hit: T) => number },
  ): Page<T> {
    const byId = new Map(hits.map((h) => [of.id(h), h]));
    let order: readonly string[] = [...byId.keys()];
    let name: string | null = null;
    let from = 0;
    if (query.cursor !== undefined) {
      const c = this.parse(query.cursor);
      const kept = this.orders.get(c.name);
      if (kept) {
        order = kept;
        name = c.name;
        from = c.at;
      } else {
        order = hits
          .filter((h) => of.rank(h) > c.rank || (of.rank(h) === c.rank && of.id(h) > c.id))
          .map((h) => of.id(h));
      }
    }
    const limit = query.limit ?? defaultLimit(principal);
    const items: T[] = [];
    let at = from;
    for (; at < order.length && items.length < limit; at++) {
      const hit = byId.get(order[at]!);
      if (hit !== undefined) items.push(hit);
    }
    const last = items.at(-1);
    if (last === undefined || !order.slice(at).some((id) => byId.has(id))) return { items, next_cursor: null };
    name ??= randomBytes(6).toString('hex');
    this.store(name, order);
    return { items, next_cursor: encodeCursor([name, at, of.rank(last), of.id(last)]) };
  }

  private parse(cursor: string): { name: string; at: number; rank: number; id: string } {
    const [name, at, rank, id] = decodeCursor(cursor, 4);
    if (
      typeof name !== 'string' ||
      typeof at !== 'number' ||
      !Number.isInteger(at) ||
      at < 0 ||
      typeof rank !== 'number' ||
      typeof id !== 'string'
    ) {
      throw new HttpError(400, 'validation_failed', 'invalid cursor', [
        { path: 'query.cursor', message: 'not a cursor of this list' },
      ]);
    }
    return { name, at, rank, id };
  }

  /** Keeps an order as the most recently used one. */
  private store(name: string, order: readonly string[]): void {
    this.orders.delete(name);
    this.orders.set(name, order);
    while (this.orders.size > this.keep) this.orders.delete(this.orders.keys().next().value!);
  }
}
