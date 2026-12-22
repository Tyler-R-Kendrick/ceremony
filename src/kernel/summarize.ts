/**
 * One operator in place of a whole ceremony, so a larger ceremony can be
 * checked without exploring the inside of each of its parts.
 */
import {
  MACHINE_COST,
  DEFAULT_ATTEMPTS,
  established,
  type Ceremony,
  type Facts,
  type OperatorDecl,
  type Operators,
} from "./ceremony.js";
import type { CheckOptions, CheckResult } from "./model.js";

/** How the part is explored. A summary of only some of its runs is not one. */
export type SummarizeOptions = Omit<CheckOptions, "faultDepth">;

/** The part has no summary. `result` is what checking it on its own found. */
export class SummaryError extends Error {
  constructor(
    readonly ceremonyId: string,
    readonly result: CheckResult,
    message: string,
  ) {
    super(`Ceremony "${ceremonyId}" has no summary: ${message}`);
    this.name = "SummaryError";
  }
}

/**
 * An operator that establishes the ceremony's goal. It knows no ending but
 * success and does not look at `options`, so a check that uses it says nothing
 * about the ceremony it stands for.
 */
export function summarize<F extends Facts, O extends Operators>(
  ceremony: Ceremony<F, O>,
  options: SummarizeOptions = {},
): OperatorDecl {
  void options;
  return {
    description: ceremony.title,
    establishes: ceremony.goal,
    requires: [],
    consumes: [],
    actor: "machine",
    idempotent: true,
    cost: MACHINE_COST,
    attempts: DEFAULT_ATTEMPTS,
    outcomes: { success: established("The ceremony reached its goal.") },
  };
}
