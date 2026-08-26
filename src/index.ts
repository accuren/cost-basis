/**
 * @accuren/cost-basis — the lot engine.
 *
 * Rebuilds cost basis across a life of moves: lots opened when you acquire,
 * consumed when you dispose, carried untouched when you merely move the
 * position somewhere else. Which lot a sale consumes is a matter of local
 * rules rather than preference, so the method is an explicit input.
 *
 * Exact decimals throughout. A basis figure that drifts is one somebody signs.
 */
import {
  type Dec,
  add,
  cmp,
  dec,
  div,
  gt,
  isNegative,
  isZero,
  mul,
  round,
  sub,
  toString,
  ZERO,
} from "@accuren/multiplier";

export type { Dec };

/**
 * Whether an event was a disposal at all is the question that comes *before*
 * which lot it consumes, so the rules live in the same library as the engine
 * they feed.
 */
export * from "./disposal.ts";

import type { Classification, Reason } from "./disposal.ts";

/** Oldest first, newest last, in the order they were acquired. */
export type Lot = {
  readonly id: string;
  /** ISO date. Holding-period rules hang off this, so it survives every move. */
  readonly acquired: string;
  readonly qty: Dec;
  /** Total cost of the remaining quantity, in the reporting currency. */
  readonly basis: Dec;
};

export type LotMatching = "fifo" | "lifo" | "average" | "spec_id";

export type Consumption = {
  readonly lotId: string;
  readonly acquired: string;
  readonly qty: Dec;
  readonly basis: Dec;
};

export type Disposal = {
  readonly consumed: readonly Consumption[];
  readonly remaining: readonly Lot[];
  readonly costOfDisposal: Dec;
  readonly proceeds: Dec;
  readonly gain: Dec;
};

const SCALE = 8;

function totalQty(lots: readonly Lot[]): Dec {
  return lots.reduce<Dec>((acc, lot) => add(acc, lot.qty), ZERO);
}

function totalBasis(lots: readonly Lot[]): Dec {
  return lots.reduce<Dec>((acc, lot) => add(acc, lot.basis), ZERO);
}

/** Order lots the way the method consumes them. */
function order(lots: readonly Lot[], method: LotMatching, specIds?: readonly string[]): Lot[] {
  const copy = [...lots];
  switch (method) {
    case "fifo":
      return copy.sort((a, b) => a.acquired.localeCompare(b.acquired));
    case "lifo":
      return copy.sort((a, b) => b.acquired.localeCompare(a.acquired));
    case "average":
      return copy;
    case "spec_id": {
      if (!specIds?.length) throw new TypeError("spec_id requires the lot ids to consume");
      const rank = new Map(specIds.map((id, i) => [id, i]));
      const known = copy.filter((l) => rank.has(l.id));
      if (known.length !== specIds.length) {
        const missing = specIds.filter((id) => !copy.some((l) => l.id === id));
        throw new RangeError(`unknown lot id: ${missing.join(", ")}`);
      }
      return known.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
    }
  }
}

/**
 * Dispose of `qty`, consuming lots by `method`.
 *
 * Throws when the holding is short: a disposal larger than the position means
 * an event is missing upstream, and inventing basis to cover it would hide
 * the bug inside a tax figure.
 */
export function dispose(
  lots: readonly Lot[],
  qty: Dec,
  proceeds: Dec,
  method: LotMatching,
  specIds?: readonly string[],
): Disposal {
  if (isNegative(qty) || isZero(qty)) throw new RangeError("disposal quantity must be positive");
  const held = totalQty(lots);
  if (gt(qty, held)) {
    throw new RangeError(`disposing ${toString(qty)} but only ${toString(held)} is held — an event is missing`);
  }

  if (method === "average") return disposeAverage(lots, qty, proceeds);

  const queue = order(lots, method, specIds);
  const consumed: Consumption[] = [];
  const untouched = new Map(lots.map((l) => [l.id, l]));
  let left = qty;

  for (const lot of queue) {
    if (isZero(left)) break;
    const take = cmp(lot.qty, left) <= 0 ? lot.qty : left;
    // Basis moves with the quantity, proportionally.
    const takenBasis = cmp(take, lot.qty) === 0 ? lot.basis : round(div(mul(lot.basis, take), lot.qty, SCALE), SCALE);

    consumed.push({ lotId: lot.id, acquired: lot.acquired, qty: take, basis: takenBasis });
    left = sub(left, take);

    const restQty = sub(lot.qty, take);
    if (isZero(restQty)) untouched.delete(lot.id);
    else untouched.set(lot.id, { ...lot, qty: restQty, basis: sub(lot.basis, takenBasis) });
  }

  if (!isZero(left)) throw new RangeError("spec_id lots did not cover the disposal");

  const costOfDisposal = consumed.reduce<Dec>((acc, c) => add(acc, c.basis), ZERO);
  return {
    consumed,
    remaining: [...untouched.values()],
    costOfDisposal,
    proceeds,
    gain: sub(proceeds, costOfDisposal),
  };
}

function disposeAverage(lots: readonly Lot[], qty: Dec, proceeds: Dec): Disposal {
  const held = totalQty(lots);
  const pooled = totalBasis(lots);
  const costOfDisposal = round(div(mul(pooled, qty), held, SCALE), SCALE);
  const restQty = sub(held, qty);

  const remaining: Lot[] = isZero(restQty)
    ? []
    : [
        {
          id: "pool",
          // The pool keeps the oldest date: holding-period relief should not
          // reset because somebody bought more.
          acquired: lots.reduce((a, l) => (l.acquired < a ? l.acquired : a), lots[0]?.acquired ?? ""),
          qty: restQty,
          basis: sub(pooled, costOfDisposal),
        },
      ];

  return {
    consumed: [{ lotId: "pool", acquired: remaining[0]?.acquired ?? "", qty, basis: costOfDisposal }],
    remaining,
    costOfDisposal,
    proceeds,
    gain: sub(proceeds, costOfDisposal),
  };
}

/** Open a lot. Acquisitions are the only thing that creates basis. */
export function acquire(lots: readonly Lot[], lot: Lot): Lot[] {
  if (isNegative(lot.qty) || isZero(lot.qty)) throw new RangeError("a lot needs a positive quantity");
  return [...lots, lot];
}

/**
 * Move the position without realising it — a self-transfer, a collateral
 * post, a bridge. Basis and acquisition dates are unchanged by design; this
 * function exists so that "nothing happens" is something you can call.
 */
export function carry(lots: readonly Lot[]): Lot[] {
  return [...lots];
}

/**
 * Split basis across assets, as entering a liquidity pool does.
 *
 * `weights` are relative and need not sum to anything in particular. The last
 * slice absorbs the rounding remainder so the parts always sum to the whole —
 * basis that evaporates into a rounding error is basis you cannot claim.
 */
export function splitBasis(basis: Dec, weights: readonly Dec[]): Dec[] {
  if (weights.length === 0) throw new TypeError("need at least one weight");
  const total = weights.reduce<Dec>((acc, w) => add(acc, w), ZERO);
  if (isZero(total)) throw new RangeError("weights sum to zero");

  const parts: Dec[] = [];
  let assigned = ZERO;
  for (let i = 0; i < weights.length - 1; i++) {
    const part = round(div(mul(basis, weights[i]!), total, SCALE), SCALE);
    parts.push(part);
    assigned = add(assigned, part);
  }
  parts.push(sub(basis, assigned));
  return parts;
}

/**
 * Income that accrued through the multiplier may also increase basis, so it
 * is not taxed twice on disposal. Whether it does is jurisdictional, which is
 * why this is a separate, explicit step rather than something the engine does
 * on its own.
 */
export function addAccruedToBasis(lots: readonly Lot[], accrued: Dec): Lot[] {
  const held = totalQty(lots);
  if (isZero(held)) return [...lots];
  const shares = splitBasis(accrued, lots.map((l) => l.qty));
  return lots.map((lot, i) => ({ ...lot, basis: add(lot.basis, shares[i]!) }));
}

/** Current position: quantity, basis, and the average cost implied by them. */
export function position(lots: readonly Lot[]): { qty: Dec; basis: Dec; unitCost: Dec } {
  const qty = totalQty(lots);
  const basis = totalBasis(lots);
  return { qty, basis, unitCost: isZero(qty) ? ZERO : round(div(basis, qty, SCALE), SCALE) };
}

export { dec, toString };

/** One step in a replay: what happened, and what it did to the lots. */
export type ReplayStep = {
  readonly index: number;
  readonly reason: Reason;
  readonly disposal: Disposal | null;
  readonly lots: readonly Lot[];
  /** True when the rules could not classify it and a human still owes an answer. */
  readonly needsReview: boolean;
};

export type ReplayInput = {
  readonly classification: Classification;
  readonly qty: Dec;
  /** Required when the classification is a disposal. */
  readonly proceeds?: Dec;
  /** Required when the event opens a lot. */
  readonly lot?: Lot;
};

/**
 * Run a classified event stream through the engine, in order.
 *
 * This is the glue that was missing: `classify` says what happened and
 * `dispose` consumes lots, but somebody had to decide which events do what.
 * Now that decision lives in one place instead of being rewritten by every
 * caller.
 *
 * Events that carry basis (self-transfers, collateral, bridges, wraps) leave
 * the lots untouched by design — the step is still recorded, so a reader can
 * see the position moved rather than wondering why nothing happened.
 */
export function replay(
  opening: readonly Lot[],
  events: readonly ReplayInput[],
  method: LotMatching,
): { lots: Lot[]; steps: ReplayStep[]; disposals: Disposal[] } {
  let lots = [...opening];
  const steps: ReplayStep[] = [];
  const disposals: Disposal[] = [];

  events.forEach((event, index) => {
    const { classification: c } = event;
    let disposal: Disposal | null = null;

    if (c.reason === "acquisition") {
      if (!event.lot) throw new TypeError(`event ${index} opens a lot but none was given`);
      lots = acquire(lots, event.lot);
    } else if (c.disposal) {
      if (!event.proceeds) throw new TypeError(`event ${index} is a disposal but has no proceeds`);
      disposal = dispose(lots, event.qty, event.proceeds, method);
      lots = [...disposal.remaining];
      disposals.push(disposal);
    } else {
      // Carries basis, or is unknown and therefore treated as not a disposal —
      // which is the safer default, but still an assumption worth flagging.
      lots = carry(lots);
    }

    steps.push({ index, reason: c.reason, disposal, lots: [...lots], needsReview: c.needsReview });
  });

  return { lots, steps, disposals };
}

/** Everything in a replay that a human still has to confirm. */
export function unresolved(steps: readonly ReplayStep[]): ReplayStep[] {
  return steps.filter((s) => s.needsReview);
}
