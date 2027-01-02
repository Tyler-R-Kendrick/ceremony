/**
 * The deliberate mistakes of `TlaMistake`, made in the controller of policy.ts.
 * `check` with one of these and TLC with the same one must name the same
 * broken property, or a property that always holds could pass for a check.
 */
import {
  absorb,
  decide,
  DEFECT,
  type Controller,
  type TlaMistake,
  type TlaProperty,
} from "../../src/kernel/index.js";

export const mistakes: Readonly<
  Record<
    TlaMistake,
    { readonly breaks: TlaProperty; readonly controller: Controller }
  >
> = {
  "keeps-what-is-lost": {
    breaks: "belief-sound",
    controller: {
      decide,
      absorb: (compiled, mind, observation) => {
        const next = absorb(compiled, mind, observation);
        return observation.kind === "act"
          ? { ...next, held: next.held | mind.held }
          : next;
      },
    },
  },
  "spends-nothing": {
    breaks: "terminates",
    controller: {
      decide,
      absorb: (compiled, mind, observation) => ({
        ...absorb(compiled, mind, observation),
        attempts: mind.attempts,
        blocked: mind.blocked,
        why: mind.why,
        probeFailures: mind.probeFailures,
        staleReports: mind.staleReports,
      }),
    },
  },
  "succeeds-early": {
    breaks: "success-sound",
    controller: {
      absorb,
      decide: (compiled, mind) =>
        mind.held !== 0 && mind.terminal === null
          ? { kind: "succeed" }
          : decide(compiled, mind),
    },
  },
  "skips-requirements": {
    breaks: "precondition",
    controller: {
      absorb,
      decide: (compiled, mind) => {
        const command = decide(compiled, mind);
        if (command.kind !== "act") return command;
        const early = compiled.operators.findLast(
          (op) =>
            (mind.blocked & (1 << op.index)) === 0 &&
            mind.attempts[op.index] === 0 &&
            (op.requires & ~mind.held) !== 0 &&
            (op.establishes & ~mind.held) !== 0,
        );
        return early === undefined
          ? command
          : { kind: "act", op: early.index, attempt: 1 };
      },
    },
  },
  "hides-residue": {
    breaks: "residue-accounted",
    controller: {
      decide,
      absorb: (compiled, mind, observation) => ({
        ...absorb(compiled, mind, observation),
        residue: 0,
      }),
    },
  },
  "blames-the-reporter": {
    breaks: "recoverable",
    controller: {
      decide,
      absorb: (compiled, mind, observation) => {
        const next = absorb(compiled, mind, observation);
        if (observation.kind !== "act") return next;
        const outcome =
          compiled.operators[observation.op]?.outcomes[observation.outcome];
        return outcome?.kind === "invalidates"
          ? { ...next, blocked: next.blocked | (1 << observation.op) }
          : next;
      },
    },
  },
  "lost-is-absent": {
    breaks: "no-duplicate-effect",
    controller: {
      decide,
      absorb: (compiled, mind, observation) => {
        const next = absorb(compiled, mind, observation);
        if (observation.kind !== "act") return next;
        const op = compiled.operators[observation.op];
        if (op === undefined) return next;
        const unsure =
          observation.outcome === DEFECT ||
          op.outcomes[observation.outcome]?.kind === "unsure";
        return unsure
          ? {
              ...next,
              absent: next.absent | (op.establishes & compiled.observable),
              unsettled: next.unsettled & ~(1 << op.index),
            }
          : next;
      },
    },
  },
};
