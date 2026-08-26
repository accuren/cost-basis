# @accuren/cost-basis

Cost-basis lot engine: lots opened when you acquire, consumed when you dispose,
carried untouched when you merely move the position somewhere else.

Which lot a sale consumes is a matter of local rules rather than preference, so
the method is an explicit argument every time.

```ts
import { acquire, dispose, splitBasis, position, dec, toString } from "@accuren/cost-basis";

let lots = [];
lots = acquire(lots, { id: "l1", acquired: "2025-10-02", qty: dec("80"), basis: dec("8000") });
lots = acquire(lots, { id: "l2", acquired: "2026-01-18", qty: dec("40"), basis: dec("6000") });

const sale = dispose(lots, dec("100"), dec("15000"), "fifo");
toString(sale.gain);        // "4000.00000000"
sale.consumed;              // which lots, in which order, for how much
sale.remaining;             // what is left, with basis moved proportionally
```

## API

- `dispose(lots, qty, proceeds, method, specIds?)` — `fifo`, `lifo`, `average`,
  or `spec_id`. Throws when the disposal exceeds the holding: that means an
  event is missing upstream, and inventing basis to cover it would hide the bug
  inside a tax figure.
- `acquire(lots, lot)` — acquisitions are the only thing that creates basis.
- `carry(lots)` — move the position without realising it. Exists so that
  "nothing happens" is something you can call explicitly.
- `splitBasis(basis, weights)` — for pool entry. The last slice absorbs the
  rounding remainder, so the parts always sum to the whole; basis that
  evaporates into a rounding error is basis you cannot claim.
- `addAccruedToBasis(lots, accrued)` — multiplier income may also raise basis
  so it is not taxed twice. Whether it does is jurisdictional, which is why
  this is a separate, deliberate step.
- `position(lots)` — quantity, basis, and implied unit cost.
- `replay(lots, events, method)` — run a classified event stream through the
  engine in order. Acquisitions open lots, disposals consume them, and events
  that carry basis leave the lots untouched while still recording a step, so a
  reader can see the position moved rather than wondering why nothing
  happened. `unresolved(steps)` collects what a human still owes an answer on.

Average-cost disposals multiply before dividing, so no intermediate rounding
happens: `14000 × 60 / 120` is exactly `7000`, not `116.66666667 × 60`.

---

## Disposal rules

Decide whether a chain event is a taxable disposal or just a move.

A generic crypto tax tool sees a token leave an address and books a sale. For a
self-custodied position that is wrong more often than it is right: the tokens
spend most of their life moving between places you control. Calling a transfer
a sale invents a gain; calling a swap a transfer hides one. The first overpays,
the second is the one that gets found.

```ts
import { classify, emptyRegistry } from "@accuren/cost-basis";

const registry = {
  ...emptyRegistry(),
  self: new Set(["0x7a1c…", "0x21b8…"]),   // label every address you control
  lending: new Set(["0xaave…"]),
  bridges: new Set(["0xbridge…"]),
  pools: new Set(["0xpool…"]),
};

classify({ hash: "0x…", block: 44_901_772, from: "0x7a1c…", to: "0xaave…", token: "NVDAx", amount: "40" }, registry);
// { disposal: false, reason: "collateral_post", encumbers: true, carriesBasis: true, … }
```

## Rules, in the order they are applied

| Event | Disposal | Reason |
|---|---|---|
| Between your own addresses | no | `self_transfer` |
| To a lending contract | no | `collateral_post` (encumbers) |
| Back from a lending contract | no | `collateral_withdraw` |
| Through a bridge | no | `bridge` |
| Into / out of a wrapper | no | `wrap` / `unwrap` |
| Into a pool | yes | `lp_entry` (needs review) |
| Out of a pool | yes | `lp_exit` (needs review) |
| Out of a lending contract to a third party | yes | `liquidation` |
| Something received back | yes | `swap` |
| In from a known third party | no | `acquisition` |
| Anything else | no | `unknown` (**needs review**) |

Nothing is silently assumed. An unmatched event comes back as `unknown` with
`needsReview: true` — a guess that reaches a tax figure unannounced is exactly
what this package exists to prevent.

**Label every address you control.** The self-transfer rule can only work for
addresses it knows are yours; an unregistered wallet of your own is
indistinguishable from a stranger's, and there is a test that says so.

## Contributing

Bugs in the arithmetic matter more here than features. If a figure comes out
wrong, open an issue with the inputs that produced it — a failing test is the
best possible bug report.

```bash
pnpm install
pnpm test        # node --test, no runner
pnpm typecheck
```

## Part of a set

Four small libraries that split the work of keeping a tax record for
self-custodied tokenized stocks. Each stands alone; use one or all four.

| Package | Does |
|---|---|
| [`@accuren/multiplier`](https://github.com/accuren/multiplier) | Exact decimals and the multiplier maths |
| **`@accuren/cost-basis`** | Lot engine, and whether the event was a sale at all — you are here |
| [`@accuren/fx`](https://github.com/accuren/fx) | Historical rates carrying source and date |
| [`@accuren/market-hours`](https://github.com/accuren/market-hours) | Sessions, staleness, and weekend exposure |

> **Not on npm yet.** Clone it, or add it as a git dependency, until the
> first release. `cost-basis` and `fx` depend on `@accuren/multiplier`, so that
> one gets published first.

**Requirements:** Node 22.18+ (native type stripping). No build step, no
bundler, no runtime dependencies — the package exports its TypeScript source
and the tests run on `node --test`.

## Licence

MIT. Part of [Accuren](https://accuren.xyz), which keeps the tax record for
self-custodied tokenized stocks. The archive is the product; the maths is not,
so the maths is public.
