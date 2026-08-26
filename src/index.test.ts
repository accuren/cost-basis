import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acquire,
  addAccruedToBasis,
  carry,
  dec,
  dispose,
  position,
  splitBasis,
  toString,
  emptyRegistry,
  classify,
  replay,
  unresolved,
  type Lot,
} from "./index.ts";

/**
 * Trailing zeros are an artefact of scale, not of value: consuming a whole lot
 * carries its basis across untouched, while a partial consumption divides and
 * lands at the division scale. Compare value where scale is incidental, and
 * assert the exact string only where the scale itself is the point.
 */
const num = (d: Parameters<typeof toString>[0]) => Number(toString(d));

const lots: Lot[] = [
  { id: "l1", acquired: "2025-10-02", qty: dec("80"), basis: dec("8000") },
  { id: "l2", acquired: "2026-01-18", qty: dec("40"), basis: dec("6000") },
];

test("fifo consumes the oldest lot first", () => {
  const d = dispose(lots, dec("100"), dec("15000"), "fifo");
  assert.deepEqual(d.consumed.map((c) => c.lotId), ["l1", "l2"]);
  // 8000 for all of l1, plus half of l2's 6000.
  assert.equal(num(d.costOfDisposal), 11000);
  assert.equal(num(d.gain), 4000);
});

test("lifo consumes the newest first and gives a different gain", () => {
  const d = dispose(lots, dec("40"), dec("6500"), "lifo");
  assert.deepEqual(d.consumed.map((c) => c.lotId), ["l2"]);
  assert.equal(num(d.gain), 500);

  const f = dispose(lots, dec("40"), dec("6500"), "fifo");
  assert.equal(num(f.gain), 2500);
});

test("average pools the basis and keeps the oldest acquisition date", () => {
  const d = dispose(lots, dec("60"), dec("9000"), "average");
  // 14000 x 60 / 120. Multiplying before dividing keeps this exact: rounding
  // the 116.66666667 unit cost first would have lost 0.0000002 of basis.
  assert.equal(num(d.costOfDisposal), 7000);
  assert.equal(d.remaining[0]?.acquired, "2025-10-02");
});

test("specific identification consumes exactly what you name", () => {
  const d = dispose(lots, dec("40"), dec("6500"), "spec_id", ["l2"]);
  assert.deepEqual(d.consumed.map((c) => c.lotId), ["l2"]);
  assert.throws(() => dispose(lots, dec("40"), dec("6500"), "spec_id"), /requires the lot ids/);
  assert.throws(() => dispose(lots, dec("40"), dec("6500"), "spec_id", ["nope"]), /unknown lot id/);
});

test("a partial consumption moves basis proportionally", () => {
  const d = dispose(lots, dec("20"), dec("3000"), "fifo");
  assert.equal(num(d.consumed[0]!.basis), 2000);
  const left = d.remaining.find((l) => l.id === "l1")!;
  assert.equal(toString(left.qty), "60");
  assert.equal(num(left.basis), 6000);
});

test("disposing more than you hold is a missing event, not a zero-basis sale", () => {
  assert.throws(() => dispose(lots, dec("500"), dec("1"), "fifo"), /an event is missing/);
});

test("a disposal must be positive", () => {
  assert.throws(() => dispose(lots, dec("0"), dec("1"), "fifo"), /must be positive/);
  assert.throws(() => dispose(lots, dec("-5"), dec("1"), "fifo"), /must be positive/);
});

test("carrying the position realises nothing", () => {
  const moved = carry(lots);
  assert.deepEqual(position(moved), position(lots));
  assert.equal(toString(position(moved).qty), "120");
});

test("split basis always sums back to the whole", () => {
  const parts = splitBasis(dec("1000"), [dec("1"), dec("1"), dec("1")]);
  const sum = parts.reduce((a, p) => Number(toString(p)) + a, 0);
  // 333.33333333 x2 plus a remainder slice — no basis evaporates.
  assert.equal(sum, 1000);
  assert.equal(parts.length, 3);
});

test("split basis rejects weights that cannot divide anything", () => {
  assert.throws(() => splitBasis(dec("100"), []), /at least one weight/);
  assert.throws(() => splitBasis(dec("100"), [dec("0"), dec("0")]), /sum to zero/);
});

test("accrued income can be added to basis so it is not taxed twice", () => {
  const raised = addAccruedToBasis(lots, dec("600"));
  // Split across 80/40, so 400 and 200.
  assert.equal(num(raised[0]!.basis), 8400);
  assert.equal(num(raised[1]!.basis), 6200);
});

test("position reports quantity, basis, and implied unit cost", () => {
  const p = position(lots);
  assert.equal(toString(p.qty), "120");
  assert.equal(toString(p.basis), "14000");
  assert.equal(toString(p.unitCost), "116.66666667");
});

test("an empty holding has no unit cost rather than a division by zero", () => {
  const p = position([]);
  assert.equal(toString(p.unitCost), "0");
});

test("a lot needs a positive quantity", () => {
  assert.throws(() => acquire([], { id: "x", acquired: "2026-01-01", qty: dec("0"), basis: dec("1") }), /positive/);
});

test("replay turns a classified event stream into lots and disposals", () => {
  const registry = { ...emptyRegistry(), self: new Set(["0xme", "0xledger"]), lending: new Set(["0xaave"]) };
  const ev = (from: string, to: string, extra = {}) => ({
    hash: "0x1", block: 1, from, to, token: "NVDAx", amount: "40", ...extra,
  });

  const result = replay(
    lots,
    [
      // Moving to your own hardware wallet: nothing realised.
      { classification: classify(ev("0xme", "0xledger"), registry), qty: dec("120") },
      // Posting collateral: still not a sale.
      { classification: classify(ev("0xme", "0xaave"), registry), qty: dec("40") },
      // Swapping 40 for USDC: this one is.
      {
        classification: classify(ev("0xme", "0xdex", { received: { token: "USDC", amount: "6800" } }), registry),
        qty: dec("40"),
        proceeds: dec("6800"),
      },
    ],
    "fifo",
  );

  assert.deepEqual(result.steps.map((s) => s.reason), ["self_transfer", "collateral_post", "swap"]);
  assert.equal(result.disposals.length, 1);
  assert.equal(num(position(result.lots).qty), 80);
  // Only the swap moved basis: 120 held, 40 gone.
  assert.equal(result.steps[0]?.disposal, null);
  assert.equal(result.steps[1]?.disposal, null);
});

test("replay refuses to invent the numbers an event did not carry", () => {
  const registry = { ...emptyRegistry(), self: new Set(["0xme"]) };
  const swap = classify(
    { hash: "0x1", block: 1, from: "0xme", to: "0xdex", token: "NVDAx", amount: "40", received: { token: "USDC", amount: "1" } },
    registry,
  );
  assert.throws(() => replay(lots, [{ classification: swap, qty: dec("40") }], "fifo"), /no proceeds/);
});

test("unresolved collects the steps a human still owes an answer on", () => {
  const registry = emptyRegistry();
  const unknown = classify({ hash: "0x1", block: 1, from: "0xa", to: "0xb", token: "NVDAx", amount: "1" }, registry);
  const { steps } = replay(lots, [{ classification: unknown, qty: dec("1") }], "fifo");
  assert.equal(unresolved(steps).length, 1);
  assert.equal(unresolved(steps)[0]?.reason, "unknown");
});
