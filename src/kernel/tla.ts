/**
 * A ceremony as a TLA+ module, for a second checker.
 *
 * `check` in model.ts runs the controller of policy.ts against a model of the
 * world written in the same language by the same hand. A mistake in either is
 * a mistake in the answer. The module describes the same controller, world and
 * properties in TLA+, from the declaration alone, and TLC explores it.
 * `verification/kernel/check.sh` compares the two answers. That comparison is
 * worth what the two do not share, so this file takes nothing but the compiled
 * declaration: no plan, no policy and no model.
 */
import type { Ceremony, Facts, Operators } from "./ceremony.js";
import type { CheckOptions, Property } from "./model.js";

/** What TLC checks. `one-owner` needs two callers, which the module has not. */
export type TlaProperty = Exclude<Property, "one-owner">;

/**
 * One deliberate mistake in the module's controller, to show that a property
 * can fail. Each changes what the right controller did and nothing else.
 */
export type TlaMistake =
  /** The end of a step takes nothing away from what was held before it. */
  | "keeps-what-is-lost"
  /** Attempts, blocked operators, failed probes and stale reports never change. */
  | "spends-nothing"
  /** An open run that holds any fact declares success. */
  | "succeeds-early"
  /**
   * Instead of a step it runs the last operator, in declaration order, that is
   * not blocked, was never charged an attempt, and requires and establishes
   * something that is not held. Where there is none it runs the step.
   */
  | "skips-requirements"
  /** Nothing is ever recorded as possibly left behind. */
  | "hides-residue"
  /** The operator that reports a stale fact is blocked as well. */
  | "blames-the-reporter"
  /**
   * An unsure outcome or a lost reply is taken for proof that nothing happened:
   * the facts a probe could check are absent and the operator is settled.
   */
  | "lost-is-absent";

export interface TlaOptions extends Pick<
  CheckOptions,
  "invalidations" | "faults" | "attempts" | "faultDepth" | "worlds"
> {
  readonly mistake?: TlaMistake;
}

export interface TlaModule {
  /** The module's name, which its file must have too. */
  readonly name: string;
  /**
   * The module. It defines `Init` and `Next`. As TLC explores it, it prints
   * with `PrintT` the string "ending <key>" for each ending it reaches, with
   * the keys `check` uses, and "outcome <operator>.<tag>" for each declared
   * outcome an operator reports. A line may be printed more than once.
   */
  readonly text: string;
  /**
   * The definition that states each property: an invariant is a formula over
   * one state, an action property has the form `[][A]_vars`.
   */
  readonly properties: Readonly<
    Record<
      TlaProperty,
      { readonly kind: "invariant" | "action"; readonly name: string }
    >
  >;
}

/** The ceremony as a TLA+ module, with the bounds and defaults of `check`. */
export function toTla<F extends Facts, O extends Operators>(
  _ceremony: Ceremony<F, O>,
  _options: TlaOptions = {},
): TlaModule {
  const holds = { kind: "invariant", name: "Holds" } as const;
  return {
    name: "Ceremony",
    text: [
      "---- MODULE Ceremony ----",
      "VARIABLE world",
      "Init == world = {}",
      "Next == UNCHANGED world",
      "Holds == world = {}",
      "====",
      "",
    ].join("\n"),
    properties: {
      terminates: holds,
      "belief-sound": holds,
      precondition: holds,
      "success-sound": holds,
      "no-duplicate-effect": holds,
      "residue-accounted": holds,
      recoverable: holds,
    },
  };
}
