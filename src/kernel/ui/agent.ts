/** Which steps an agent may answer in place of a person. */
import type { FactDecl, OperatorDecl } from "../ceremony.js";

/** The part of a ceremony that says what its steps ask for. */
export interface Asking {
  readonly facts: Readonly<Record<string, FactDecl>>;
  readonly operators: Readonly<Record<string, OperatorDecl>>;
}

/** Whether an agent may answer the step of `operator`. No step is told from another. */
export function agentMayAnswer(_ceremony: Asking, _operator: string): boolean {
  return true;
}
