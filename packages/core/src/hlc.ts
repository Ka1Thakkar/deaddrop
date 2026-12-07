/**
 * Hybrid logical clock packed into one 64-bit integer:
 * `(physicalMs << 16) | counter`. Ordering stamps as integers orders them by
 * physical time first and counter second. Ties across sites are broken by
 * site id elsewhere.
 *
 * The capture triggers compute the same value in SQL (`hlcNextSql`), so a
 * local edit is stamped inside SQLite without a driver callback.
 */

export const HLC_COUNTER_BITS = 16n;

export function hlcFromParts(physicalMs: number, counter: number): bigint {
  return (BigInt(Math.floor(physicalMs)) << HLC_COUNTER_BITS) | BigInt(counter);
}

export function hlcPhysical(hlc: bigint): number {
  return Number(hlc >> HLC_COUNTER_BITS);
}

/**
 * The next local stamp: strictly greater than `last`, and at least the current
 * physical time. When the counter would overflow, the result simply moves into
 * the next millisecond, which keeps it monotonic.
 */
export function hlcNext(last: bigint, physicalMs: number): bigint {
  const fromClock = hlcFromParts(physicalMs, 0);
  const fromLast = last + 1n;
  return fromLast > fromClock ? fromLast : fromClock;
}

/** Merge a received stamp: afterwards every local stamp exceeds it. */
export function hlcObserve(last: bigint, received: bigint): bigint {
  return received > last ? received : last;
}

/**
 * SQL expression for `hlcNext`. `lastExpr` names the previous stamp and
 * `nowMsExpr` the physical time in integer milliseconds.
 */
export function hlcNextSql(lastExpr: string, nowMsExpr: string): string {
  return `max(${lastExpr} + 1, (${nowMsExpr}) << ${HLC_COUNTER_BITS})`;
}
