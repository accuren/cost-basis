import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, emptyRegistry, needsReview, type ChainEvent, type Registry } from "./disposal.ts";

const ME = "0x7a1c";
const MY_LEDGER = "0x21b8";
const AAVE = "0xaave";
const BRIDGE = "0xbridge";
const POOL = "0xpool";
const WRAPPER = "0xwrap";
const STRANGER = "0xdead";

const registry: Registry = {
  ...emptyRegistry(),
  self: new Set([ME, MY_LEDGER]),
  lending: new Set([AAVE]),
  bridges: new Set([BRIDGE]),
  pools: new Set([POOL]),
  wrappers: new Set([WRAPPER]),
  external: new Set([STRANGER]),
};

const event = (from: string, to: string, extra: Partial<ChainEvent> = {}): ChainEvent => ({
  hash: "0xabc",
  block: 44_901_772,
  from,
  to,
  token: "NVDAx",
  amount: "40",
  ...extra,
});

test("moving between your own wallets is not a sale", () => {
  const r = classify(event(ME, MY_LEDGER), registry);
  assert.equal(r.disposal, false);
  assert.equal(r.reason, "self_transfer");
  assert.equal(r.carriesBasis, true);
});

test("address casing does not turn your own wallet into a stranger", () => {
  const r = classify(event(ME.toUpperCase(), MY_LEDGER), registry);
  assert.equal(r.reason, "self_transfer");
});

test("posting collateral is not a sale, but it does encumber", () => {
  const r = classify(event(ME, AAVE), registry);
  assert.equal(r.disposal, false);
  assert.equal(r.reason, "collateral_post");
  assert.equal(r.encumbers, true);
});

test("withdrawing collateral clears the encumbrance", () => {
  const r = classify(event(AAVE, ME), registry);
  assert.equal(r.reason, "collateral_withdraw");
  assert.equal(r.encumbers, false);
});

test("bridging carries basis in both directions", () => {
  assert.equal(classify(event(ME, BRIDGE), registry).reason, "bridge");
  assert.equal(classify(event(BRIDGE, ME), registry).reason, "bridge");
  assert.equal(classify(event(ME, BRIDGE), registry).disposal, false);
});

test("wrapping and unwrapping realise nothing", () => {
  assert.equal(classify(event(ME, WRAPPER), registry).reason, "wrap");
  assert.equal(classify(event(WRAPPER, ME), registry).reason, "unwrap");
});

test("entering a pool is a disposal and still asks for review", () => {
  const r = classify(event(ME, POOL), registry);
  assert.equal(r.disposal, true);
  assert.equal(r.reason, "lp_entry");
  assert.equal(r.needsReview, true);
});

test("liquidation is a disposal whether or not you chose it", () => {
  const r = classify(event(AAVE, STRANGER), registry);
  assert.equal(r.disposal, true);
  assert.equal(r.reason, "liquidation");
});

test("a swap realises the lot", () => {
  const r = classify(event(ME, STRANGER, { received: { token: "USDC", amount: "6800" } }), registry);
  assert.equal(r.disposal, true);
  assert.equal(r.reason, "swap");
  assert.match(r.explain, /USDC/);
});

test("tokens arriving from someone else open a lot", () => {
  const r = classify(event(STRANGER, ME), registry);
  assert.equal(r.reason, "acquisition");
  assert.equal(r.disposal, false);
});

test("an unmatched event is flagged, never silently assumed", () => {
  const r = classify(event("0xnew", "0xalsonew"), registry);
  assert.equal(r.reason, "unknown");
  assert.equal(r.needsReview, true);
  assert.match(r.explain, /Label it/);
});

test("an unlabelled wallet of your own looks like a stranger's", () => {
  // The documented failure mode: forget to register an address and a
  // self-transfer stops looking like one.
  const r = classify(event(ME, "0xmy_other_wallet", { received: undefined }), registry);
  assert.notEqual(r.reason, "self_transfer");
  assert.equal(r.needsReview, true);
});

test("needsReview collects everything a human still owes an answer on", () => {
  const results = [
    classify(event(ME, MY_LEDGER), registry),
    classify(event(ME, POOL), registry),
    classify(event("0xa", "0xb"), registry),
  ];
  assert.equal(needsReview(results).length, 2);
});
