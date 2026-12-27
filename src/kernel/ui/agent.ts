/**
 * Which steps an agent may answer in place of a person. A step is a person's
 * where it asks for a secret, sends them to a provider, asks for their consent,
 * or where what it establishes is a secret.
 */
import type { FactDecl, InterfaceSpec, OperatorDecl } from "../ceremony.js";

/** The part of a ceremony that says what its steps ask for. */
export interface Asking {
  readonly facts: Readonly<Record<string, FactDecl>>;
  readonly operators: Readonly<Record<string, OperatorDecl>>;
}

/**
 * Whether an interface by itself is a person's to answer. One that asks for
 * nothing but a choice of button asks for consent.
 */
export function isForPerson({ fields = [], actions }: InterfaceSpec): boolean {
  return (
    fields.length === 0 ||
    fields.some(({ kind }) => kind === "secret") ||
    actions.some(({ leavesPage }) => leavesPage)
  );
}

/** Whether an agent may answer the step of `operator`. */
export function agentMayAnswer(ceremony: Asking, operator: string): boolean {
  if (!Object.hasOwn(ceremony.operators, operator)) return false;
  const step = ceremony.operators[operator] as OperatorDecl;
  return (
    step.actor === "human" &&
    step.interface !== undefined &&
    !isForPerson(step.interface) &&
    step.establishes.every((fact) => ceremony.facts[fact]?.secret === false)
  );
}
