/**
 * What may come after what in a flow, worked out a second time.
 *
 * `examples/kernel/flows.json` is held against this. The model checker plays
 * every environment against the kernel's own controller, and here that
 * controller is listened to: which mind it had, what it was told and which mind
 * came of it. An interface is a mind whose next step is a person's, and what may
 * follow it is what can be reached from the end of that step.
 */
import {
  check,
  freshMind,
  kernelController,
  mindKey,
  type Ceremony,
  type CheckOptions,
  type Command,
  type Controller,
  type Mind,
} from "../../src/kernel/index.js";
import type { Compiled } from "../../src/kernel/ceremony.js";
import { catalog } from "../../src/kernel/flows/catalog.js";
import {
  githubAppAccess,
  githubUserAccess,
} from "../../src/kernel/flows/github-app.js";

/** Every flow there is, by the name it is exported under. */
export const flows = {
  githubAppAccess,
  githubUserAccess,
  ...catalog,
} as unknown as Readonly<Record<string, Ceremony>>;

export type Transitions = Readonly<Record<string, readonly string[]>>;

export interface ComesAfter {
  readonly first: readonly string[];
  readonly follows: Transitions;
}

/** The name of an ending, or null while the run goes on. */
export function endingOf(command: Command): string | null {
  if (command.kind === "succeed") return "success";
  if (command.kind !== "fail") return null;
  const { failure } = command;
  return failure.kind === "terminal" ? failure.reason : failure.kind;
}

interface Known {
  /** The interface or ending this mind has come to, or null between two. */
  readonly at: string | null;
  readonly ended: boolean;
  /** Minds after the step the interface stands for. */
  readonly answered: Set<string>;
  /** Minds after a probe, or after a value turned out to be missing. */
  readonly learnt: Set<string>;
}

/**
 * How far the checker goes. A run of these flows is ended by its eighth stale
 * belief or a later one, and few faults do not get there, so the number is
 * capped, as the checker itself caps attempts. With the lower cap a run ends as
 * "unstable" before a second belief can turn out stale and lead anywhere, so
 * there is a higher one too. Every flow was also explored with no bound on
 * faults and no such cap, those of more than 600,000 states up to that many or
 * to five faults, and that found no transition these two do not.
 */
const EXPLORED: readonly { staleReports: number; options: CheckOptions }[] = [
  { staleReports: 2, options: { invalidations: 2, faultDepth: 3 } },
  { staleReports: 3, options: { invalidations: 2, faultDepth: 4 } },
];

export function comesAfter(ceremony: Ceremony): ComesAfter {
  const first = new Set<string>();
  const follows = new Map<string, Set<string>>();
  for (const { staleReports, options } of EXPLORED) {
    const minds = new Map<string, Known>();
    const known = (compiled: Compiled, mind: Mind): Known => {
      const key = mindKey(mind);
      let entry = minds.get(key);
      if (entry === undefined) {
        const command = kernelController.decide(compiled, mind);
        const step =
          command.kind === "act" ? compiled.operators[command.op] : undefined;
        const ending = endingOf(command);
        entry = {
          at: ending ?? (step?.human === true ? step.id : null),
          ended: ending !== null,
          answered: new Set(),
          learnt: new Set(),
        };
        minds.set(key, entry);
      }
      return entry;
    };
    const listening: Controller = {
      ...kernelController,
      absorb: (compiled, mind, observation) => {
        const next = kernelController.absorb(compiled, mind, observation);
        known(compiled, next);
        const from = known(compiled, mind);
        (observation.kind === "act" ? from.answered : from.learnt).add(
          mindKey(next),
        );
        return next;
      },
    };
    const result = check(
      { ...ceremony, compiled: { ...ceremony.compiled, staleReports } },
      { ...options, controller: listening },
    );
    if (!result.complete) throw new Error(`${ceremony.id} is too large`);

    /**
     * What the page may come to next, going on from these minds. A mind that is
     * at an interface or a success may yet go on without anybody seeing it: a
     * value it reads can turn out to be missing.
     */
    const next = (from: Iterable<string>, into: Set<string>): void => {
      const seen = new Set(from);
      for (const key of seen) {
        const mind = minds.get(key) as Known;
        if (mind.at !== null) into.add(mind.at);
        for (const after of mind.learnt) seen.add(after);
        if (mind.at === null)
          for (const after of mind.answered) seen.add(after);
      }
    };
    next([mindKey(freshMind(ceremony.compiled))], first);
    for (const { at, ended, answered } of minds.values()) {
      if (at === null || ended) continue;
      const after = follows.get(at) ?? new Set();
      follows.set(at, after);
      next(answered, after);
    }
  }
  return {
    first: [...first].sort(),
    follows: Object.fromEntries(
      [...follows].map(([from, to]) => [from, [...to].sort()]),
    ),
  };
}
