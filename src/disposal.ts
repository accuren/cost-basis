/**
 * @accuren/disposal-rules — is this a taxable disposal, or just a move?
 *
 * A generic crypto tax tool sees a token leave an address and books a sale.
 * For a self-custodied position that is wrong more often than it is right:
 * the tokens spend most of their life moving between places you control.
 * Calling a transfer a sale invents a gain; calling a swap a transfer hides
 * one. The first overpays, the second is the one that gets found.
 *
 * Rules only. No model, no network, no tax advice — the output says what
 * happened and why, and leaves the treatment to whoever files.
 */

export type Address = string;

/** One movement of tokens, as an indexer would hand it over. */
export type ChainEvent = {
  readonly hash: string;
  readonly block: number;
  readonly from: Address;
  readonly to: Address;
  readonly token: string;
  /** Decimal string. This package never does arithmetic on it. */
  readonly amount: string;
  /** Anything received back in the same transaction. */
  readonly received?: { readonly token: string; readonly amount: string } | undefined;
};

/** What the caller knows about the addresses involved. */
export type Registry = {
  /** Addresses the holder controls. Label them all: an unlabelled address of your own looks like a stranger's. */
  readonly self: ReadonlySet<Address>;
  readonly lending: ReadonlySet<Address>;
  readonly bridges: ReadonlySet<Address>;
  readonly pools: ReadonlySet<Address>;
  /** Wrapper contracts that hand back the same economic asset. */
  readonly wrappers: ReadonlySet<Address>;
  /** Addresses known to be somebody else's — a real counterparty. */
  readonly external?: ReadonlySet<Address> | undefined;
};

export type Reason =
  | "self_transfer"
  | "collateral_post"
  | "collateral_withdraw"
  | "bridge"
  | "wrap"
  | "unwrap"
  | "lp_entry"
  | "lp_exit"
  | "swap"
  | "liquidation"
  | "acquisition"
  | "unknown";

export type Classification = {
  readonly disposal: boolean;
  readonly reason: Reason;
  /** True when no rule matched: label it, flag it, never assume it. */
  readonly needsReview: boolean;
  /** Basis moves with the position rather than being realised. */
  readonly carriesBasis: boolean;
  /** Position is pledged but still yours. */
  readonly encumbers?: boolean;
  readonly explain: string;
};

const lower = (a: Address) => a.toLowerCase();

function has(set: ReadonlySet<Address> | undefined, a: Address): boolean {
  if (!set) return false;
  if (set.has(a)) return true;
  for (const entry of set) if (lower(entry) === lower(a)) return true;
  return false;
}

/**
 * Classify one event.
 *
 * Rules are ordered: the first match wins, and the order encodes which
 * mistake is worse. Anything unmatched is `unknown` with `needsReview` — a
 * guess that reaches a tax figure unannounced is the failure mode this whole
 * package exists to avoid.
 */
export function classify(event: ChainEvent, registry: Registry): Classification {
  const fromSelf = has(registry.self, event.from);
  const toSelf = has(registry.self, event.to);

  if (fromSelf && toSelf) {
    return {
      disposal: false,
      reason: "self_transfer",
      needsReview: false,
      carriesBasis: true,
      explain: "Both addresses are yours, so nothing was disposed of. Basis and acquisition date carry across.",
    };
  }

  if (fromSelf && has(registry.lending, event.to)) {
    return {
      disposal: false,
      reason: "collateral_post",
      needsReview: false,
      carriesBasis: true,
      encumbers: true,
      explain: "Pledged as collateral. You still direct the position, so it is not a sale — but it can now be liquidated.",
    };
  }

  if (toSelf && has(registry.lending, event.from)) {
    return {
      disposal: false,
      reason: "collateral_withdraw",
      needsReview: false,
      carriesBasis: true,
      encumbers: false,
      explain: "Collateral returned to you. The encumbrance clears; basis never moved.",
    };
  }

  if ((fromSelf && has(registry.bridges, event.to)) || (toSelf && has(registry.bridges, event.from))) {
    return {
      disposal: false,
      reason: "bridge",
      needsReview: false,
      carriesBasis: true,
      explain: "The same position on another chain. Basis and acquisition date cross with it.",
    };
  }

  if (fromSelf && has(registry.wrappers, event.to)) {
    return {
      disposal: false,
      reason: "wrap",
      needsReview: false,
      carriesBasis: true,
      explain: "Wrapped into the same economic asset. Nothing was realised.",
    };
  }

  if (toSelf && has(registry.wrappers, event.from)) {
    return {
      disposal: false,
      reason: "unwrap",
      needsReview: false,
      carriesBasis: true,
      explain: "Unwrapped back to the underlying token. Nothing was realised.",
    };
  }

  if (fromSelf && has(registry.pools, event.to)) {
    return {
      disposal: true,
      reason: "lp_entry",
      needsReview: true,
      carriesBasis: false,
      explain:
        "Entering a pool usually disposes of part of the position and splits the basis across the pool assets. Treatment varies by jurisdiction, so confirm it.",
    };
  }

  if (toSelf && has(registry.pools, event.from)) {
    return {
      disposal: true,
      reason: "lp_exit",
      needsReview: true,
      carriesBasis: false,
      explain: "Leaving a pool realises the position as it stood, which is rarely the position you put in.",
    };
  }

  if (has(registry.lending, event.from) && !toSelf) {
    return {
      disposal: true,
      reason: "liquidation",
      needsReview: false,
      carriesBasis: false,
      explain: "Collateral was liquidated. This is a disposal at the liquidation price, whether or not you chose it.",
    };
  }

  if (fromSelf && event.received) {
    return {
      disposal: true,
      reason: "swap",
      needsReview: false,
      carriesBasis: false,
      explain: `Swapped for ${event.received.token}. The old lot is realised and a new one opens.`,
    };
  }

  if (toSelf && !fromSelf && has(registry.external, event.from)) {
    return {
      disposal: false,
      reason: "acquisition",
      needsReview: false,
      carriesBasis: false,
      explain: "Tokens arrived from someone else. This opens a lot rather than closing one.",
    };
  }

  return {
    disposal: false,
    reason: "unknown",
    needsReview: true,
    carriesBasis: true,
    explain:
      "No rule matched. Label it before it reaches a tax figure — assuming it is not a disposal is the safer default, but it is still an assumption.",
  };
}

/** Convenience: everything that still needs a human. */
export function needsReview(results: readonly Classification[]): Classification[] {
  return results.filter((r) => r.needsReview);
}

/** A registry with nothing in it — useful as a base to spread over. */
export function emptyRegistry(): Registry {
  return {
    self: new Set(),
    lending: new Set(),
    bridges: new Set(),
    pools: new Set(),
    wrappers: new Set(),
  };
}
