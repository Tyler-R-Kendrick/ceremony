/**
 * Explicit-state model checker for a ceremony.
 *
 * The controller under test is the real one: `decide` and `absorb` from
 * policy.ts. Only the world is a model, and its contract is exactly what the
 * declarations say: which facts exist, which the environment can take away,
 * and which outcomes each operator can report. The checker plays every
 * environment that contract allows against the controller and checks the
 * properties below on every state it reaches.
 *
 * A write whose reply was lost may land after any later step, the end of the
 * run included. Three things stop it: what it required is gone, a probe has
 * answered that what it establishes is absent, or a later attempt carrying the
 * same idempotency key (`Mind.unsettled`) has taken effect in its place.
 *
 * Before a step, a page or success reads values, the vault may turn out not to
 * have one. The checker then does what the interpreter does (`inCustody` in
 * run.ts): a probe looks for the fact, and a value no probe brings back is
 * reported lost. A drop shows only when the value is read, so it is played
 * there, and it is taken from the same allowance as the environment's removals.
 * A value that was never stored, because its fact was only inferred from one
 * that rests on it, looks the same and is covered by the same step.
 *
 * An operator that stands for a part (`OperatorDecl.inside`) takes effect twice
 * as soon as one step inside it does. Whether the part would run that step is
 * asked of the controller itself, with that step's facts as the goal. A part in
 * which one step builds on another (`OperatorDecl.order`) must not run while the
 * plan that the ranking measure is taken from does without it: the steps inside
 * before the last would not lower the measure.
 *
 * Such a part gives up when one of its steps has, though the others have not.
 * Once the rest has made what that step could not, they go on. So where the rest
 * can make what the part does, a part that gave up may be taken up again, as
 * often as it has steps left to give up. That is no step of the controller, and
 * the ranking measure is not asked to fall on it.
 *
 * With `controllers: 2` a machine step is no longer one transition. Its begin
 * entry, its call and its reply are apart, time passes between them, and a
 * second caller may come at any of these moments. The rules it meets are the
 * ones `advance` uses, `takesOver` and `starts` in run.ts, and the contract of
 * `Journal.append`. Three things keep this small and lose nothing:
 *
 * - A caller that can write nothing and will make no call is dropped. Under the
 *   rules above that is every caller whose step was taken over: a call it made
 *   is a lost reply, and one it did not make is never made.
 * - The environment moves between steps and not inside one. What it does while
 *   a step is out could as well have come before the begin entry or after the
 *   reply, as the controller learns nothing in between.
 * - Time matters only around the end of a lease, so the clock stops at the last
 *   moment before it, at the end itself and once after it.
 */
import {
  bits,
  names,
  type Ceremony,
  type Facts,
  type OperatorDecl,
  type Operators,
  type Compiled,
  type CompiledOperator,
  type CompiledOutcome,
} from "./ceremony.js";
import { plan } from "./plan.js";
import {
  absorb,
  decide,
  DEFECT,
  DEFECT_TAG,
  freshMind,
  mindKey,
  planToGo,
  rank,
  type Command,
  type Failure,
  type Mind,
} from "./policy.js";
import { LEASE_MS, starts, takesOver, type Lease } from "./run.js";

export type Property =
  /** Every controller step lowers the ranking measure, so every run ends. */
  | "terminates"
  /** What the controller believes is true, or was until the world changed it. */
  | "belief-sound"
  /** An operator only runs when the controller holds all it requires. */
  | "precondition"
  /** Success is only declared with every goal fact held. */
  | "success-sound"
  /** A non-idempotent effect never lands on top of itself. */
  | "no-duplicate-effect"
  /** No call of a machine step starts while that step is out under another caller's lease. */
  | "one-owner"
  /** Anything the run may have left behind is reported. */
  | "residue-accounted"
  /** While probes alone could still find a way, a cooperating world reaches success. */
  | "recoverable";

export interface Violation {
  readonly property: Property;
  readonly message: string;
  /** Shortest run that shows it, one line per step. */
  readonly trace: readonly string[];
}

export interface Ending {
  readonly status: "success" | "failed";
  /** Stable identifier of the failure, or "success". */
  readonly key: string;
  readonly failure: Failure | null;
  readonly count: number;
  /** Shortest run that reaches this ending. */
  readonly trace: readonly string[];
}

export interface CheckOptions {
  /**
   * Facts the environment may take away, and values the vault may drop, during
   * one run. Default 1.
   */
  readonly invalidations?: number;
  /** Faults after which a cooperating world must still reach success. Default 1. */
  readonly faults?: number;
  /**
   * Cap on each operator's attempts and on the probe budget while checking.
   * The properties do not depend on the size of a budget, only on it running
   * out, so a small one covers the same branches in far fewer states. Default 2.
   */
  readonly attempts?: number;
  /**
   * Explore only runs in which at most this many things go wrong. Default:
   * no limit. A large ceremony that cannot be explored without one is checked
   * against every combination of up to this many faults instead, and the
   * result says so.
   */
  readonly faultDepth?: number;
  /** Stop after this many states and report an incomplete check. */
  readonly maxStates?: number;
  /** Starting worlds, as fact-name lists. Default: every world a run can start in. */
  readonly worlds?: readonly (readonly string[])[];
  /** The controller to check. Default: the kernel's own. */
  readonly controller?: Controller;
  /**
   * Callers of `advance` on one journal. With 2, both may have read the same
   * journal, a caller may be given up on, and time passes between a machine
   * step's begin entry, its call and its reply. Default 1.
   */
  readonly controllers?: 1 | 2;
  /** The journal two controllers share. Default: the contract of `Journal.append`. */
  readonly journal?: JournalRule;
}

export interface JournalRule {
  /** Whether a journal of `length` entries takes one written for position `seq`. */
  readonly accepts: (seq: number, length: number) => boolean;
}

/** The functions a controller is. Tests swap in broken ones to see each property fail. */
export interface Controller {
  readonly decide: typeof decide;
  readonly absorb: typeof absorb;
  /** Work begun under this lease is taken for a crash. Default: `advance`'s rule. */
  readonly takesOver?: (lease: Lease, now: number) => boolean;
  /** A step begun under this lease may be called. Default: `advance`'s rule. */
  readonly starts?: (lease: Lease, now: number) => boolean;
}

export const kernelController: Controller = {
  decide,
  absorb,
  takesOver,
  starts,
};

export interface CheckResult {
  readonly ceremony: string;
  /** False when `maxStates` was reached; nothing is proven then. */
  readonly complete: boolean;
  readonly states: number;
  readonly transitions: number;
  readonly initialWorlds: number;
  readonly bounds: {
    readonly invalidations: number;
    readonly faults: number;
    readonly attempts: number;
    /** Faults per run explored; null when every run was explored. */
    readonly faultDepth: number | null;
    readonly controllers: 1 | 2;
  };
  readonly violations: readonly Violation[];
  readonly endings: readonly Ending[];
  readonly operatorsUsed: readonly string[];
  readonly operatorsUnused: readonly string[];
  /** Declared outcomes no run produced: dead branches of the declaration. */
  readonly outcomesUnseen: readonly string[];
}

interface Config {
  readonly world: number;
  /** Facts the environment removed since the controller last saw them. */
  readonly stale: number;
  /** Operators whose effect left something nobody holds. */
  readonly residue: number;
  /** Operators with a lost write that may still land. */
  readonly late: number;
  /** Of those, the ones a later attempt under a new key has already overtaken. */
  readonly overtaken: number;
  /** Facts whose value the vault has dropped and nothing has stored since. */
  readonly missing: number;
  /** A fact a probe found, whose value was dropped again before it was read; -1 if none. */
  readonly droppedAgain: number;
  readonly invalidations: number;
  readonly mind: Mind;
  /** The machine step the journal ends with; null between steps, and always for one controller. */
  readonly begun: Begun | null;
  /** A caller the journal has moved on without that still has a call out or to make. */
  readonly other: Other | null;
  /** Per operator: how often the part it stands for may still go on after giving up. */
  readonly goesOn: readonly number[];
}

/** A machine step someone has begun. */
interface Begun {
  /** Its call has been made. */
  readonly called: boolean;
  /** Time until its lease ends; not positive once it has. */
  readonly left: number;
}

interface Other extends Begun {
  readonly op: number;
  /**
   * What its idempotency key means to the provider by now: still the one the
   * next attempt carries, one no later attempt carries, or one under which
   * the effect has already been had.
   */
  readonly key: "same" | "old" | "spent";
}

interface Successor {
  readonly label: string;
  readonly config: Config;
  /** The step is something going wrong that a run should survive. */
  readonly fault: boolean;
  /** Declared outcome tag this step exercised, as "operator.tag". */
  readonly exercised?: string;
  readonly duplicate?: string;
  /** This starts a call of a step that is out under another caller's lease. */
  readonly twoOwners?: string;
  /** A probe found a fact that was held all along and only its value was missing. */
  readonly foundAgain?: boolean;
}

function configKey(config: Config): string {
  const { begun, other } = config;
  const callers =
    begun === null && other === null
      ? ""
      : `${begun ? `${begun.called},${begun.left}` : ""};${other ? `${other.op},${other.called},${other.left},${other.key}` : ""}/`;
  return `${callers}${config.world},${config.stale},${config.residue},${config.late},${config.overtaken},${config.missing},${config.droppedAgain},${config.invalidations}/${config.goesOn.join(".")}/${config.mind.unsettled}/${mindKey(config.mind)}`;
}

function show(compiled: Compiled, mask: number): string {
  return `{${names(compiled, mask).join(", ")}}`;
}

/** The facts whose values are read before a command goes ahead, in order. */
interface Reads {
  readonly operators: readonly (readonly number[])[];
  readonly goal: readonly number[];
}

function readsOf<F extends Facts, O extends Operators>(
  ceremony: Ceremony<F, O>,
): Reads {
  const { compiled } = ceremony;
  return {
    operators: compiled.operators.map((op) => {
      const declared = ceremony.operators[op.id] as OperatorDecl;
      const read = op.human
        ? (declared.interface?.shows ?? [])
        : declared.requires;
      return read.map((name) => compiled.factIndex.get(name) as number);
    }),
    goal: bits(compiled.goal),
  };
}

function readFor(reads: Reads, command: Command): readonly number[] {
  if (command.kind === "act") return reads.operators[command.op] ?? [];
  return command.kind === "succeed" ? reads.goal : [];
}

/** What the interpreter does next: the controller's command, or the care of a missing value. */
type Step = Command | { readonly kind: "lost"; readonly fact: number };

function stepFor(
  compiled: Compiled,
  reads: Reads,
  config: Config,
  command: Command,
): Step {
  if (config.droppedAgain >= 0) {
    return { kind: "lost", fact: config.droppedAgain };
  }
  const fact = readFor(reads, command).find(
    (f) => (config.missing & (1 << f)) !== 0,
  );
  if (fact === undefined) return command;
  return (compiled.observable & (1 << fact)) !== 0
    ? { kind: "probe", fact }
    : { kind: "lost", fact };
}

/**
 * Every world a run can start in: any set of facts in which nothing holds
 * without what it requires. Facts no probe can check exist only as custody,
 * so a run starts already believing the ones that hold.
 */
export function startingWorlds(compiled: Compiled): number[] {
  const order = compiled.factNames
    .map((_, index) => index)
    .sort(
      (a, b) =>
        bits(compiled.below[a] as number).length -
        bits(compiled.below[b] as number).length,
    );
  const out: number[] = [];
  const walk = (at: number, world: number): void => {
    if (at === order.length) {
      out.push(world);
      return;
    }
    const f = order[at] as number;
    walk(at + 1, world);
    const needs = (compiled.below[f] as number) & ~(1 << f);
    if ((world & needs) === needs) walk(at + 1, world | (1 << f));
  };
  walk(0, 0);
  return out;
}

function startingMind(
  ctl: Controller,
  compiled: Compiled,
  world: number,
): Mind {
  return ctl.absorb(compiled, freshMind(compiled), {
    kind: "custody",
    facts: world,
  });
}

/** The configuration with these operators' lost writes no longer on their way. */
function withoutLate(config: Config, ops: number): Config {
  if ((config.late & ops) === 0) return config;
  return {
    ...config,
    late: config.late & ~ops,
    overtaken: config.overtaken & ~ops,
  };
}

/** A lost write is refused for good once anything it required is gone. */
function refuseLate(compiled: Compiled, config: Config): Config {
  let refused = 0;
  for (const index of bits(config.late)) {
    const { requires } = compiled.operators[index] as CompiledOperator;
    if ((config.world & requires) !== requires) refused |= 1 << index;
  }
  return withoutLate(config, refused);
}

/**
 * What the controller makes of an observation. `stored` are the facts whose
 * values reach the vault with it. An absent fact has no value to miss.
 */
function learn(
  ctl: Controller,
  compiled: Compiled,
  config: Config,
  observation: Parameters<Controller["absorb"]>[2],
  stored = 0,
): Config {
  const mind = ctl.absorb(compiled, config.mind, observation);
  return { ...config, mind, missing: config.missing & ~stored & ~mind.absent };
}

/**
 * The vault no longer has a fact's value. Where no probe can find the value,
 * nobody holds it, so the fact is gone with all that rests on it.
 */
function dropped(compiled: Compiled, config: Config, f: number): Config {
  const bit = 1 << f;
  const lost =
    (compiled.discoverable & bit) !== 0
      ? 0
      : (compiled.above[f] as number) & config.world;
  return refuseLate(compiled, {
    ...config,
    world: config.world & ~lost,
    stale: config.stale | lost,
    missing: config.missing | bit,
    invalidations: config.invalidations - 1,
  });
}

/** The values about to be read that the vault may turn out to have dropped. */
function drops(
  compiled: Compiled,
  reads: Reads,
  config: Config,
  command: Command,
): Successor[] {
  if (config.invalidations === 0) return [];
  return readFor(reads, command)
    .filter((f) => (config.mind.held & ~config.missing & (1 << f)) !== 0)
    .map((f) => ({
      label: `the vault drops ${compiled.factNames[f]}`,
      fault: true,
      config: dropped(compiled, config, f),
    }));
}

/** The interpreter reports a value that no probe brought back. */
function reportLost(
  ctl: Controller,
  compiled: Compiled,
  config: Config,
  fact: number,
): Successor {
  return {
    label: `the value of ${compiled.factNames[fact]} is reported lost`,
    // The drop was the fault; this is the rest of it.
    fault: false,
    config: learn(
      ctl,
      compiled,
      { ...config, droppedAgain: -1 },
      { kind: "lost", fact },
    ),
  };
}

/** The other caller's key once `op` is settled, by its success or by a probe. */
function settleKey(config: Config, ops: number, key: Other["key"]): Config {
  const { other } = config;
  return other !== null && other.key === "same" && (ops & (1 << other.op)) !== 0
    ? { ...config, other: { ...other, key } }
    : config;
}

/** What a probe's true answer changes outside the controller's mind. */
function probed(
  compiled: Compiled,
  config: Config,
  f: number,
  holds: boolean,
): Config {
  // Seeing a fact gone ends the excuse for believing what rests on it.
  const stale =
    config.stale & ~(holds ? 1 << f : (compiled.above[f] as number));
  if (holds) return { ...config, stale };
  let settled = 0;
  for (const op of compiled.operators) {
    if ((op.establishes & (1 << f)) !== 0) settled |= 1 << op.index;
  }
  return { ...settleKey(withoutLate(config, settled), settled, "old"), stale };
}

/** A ceremony that wants only what one step inside a part makes, for each such step. */
const innerGoals = new WeakMap<Compiled, Map<number, readonly Compiled[]>>();

function innerGoalsOf(
  compiled: Compiled,
  op: CompiledOperator,
): readonly Compiled[] {
  let ofEach = innerGoals.get(compiled);
  if (ofEach === undefined) {
    ofEach = new Map();
    innerGoals.set(compiled, ofEach);
  }
  let goals = ofEach.get(op.index);
  if (goals === undefined) {
    goals = op.inside.map(({ establishes, human }) => ({
      ...compiled,
      goal: establishes,
      allOperators: 1 << op.index,
      operators: compiled.operators.map((other) =>
        other.index === op.index
          ? {
              ...op,
              establishes,
              human,
              inside: [],
              // One reply may be lost before the step in question.
              attempts: op.attempts + 1,
            }
          : other,
      ),
    }));
    ofEach.set(op.index, goals);
  }
  return goals;
}

/**
 * Whether the part `op` stands for would run its inner step `at` now. The
 * controller skips a step whose facts it believes, and asks a probe before one
 * whose facts it does not know.
 */
function runsInside(
  ctl: Controller,
  compiled: Compiled,
  mind: Mind,
  op: CompiledOperator,
  at: number,
): boolean {
  const only = innerGoalsOf(compiled, op)[at] as Compiled;
  // Learning nothing still settles which steps of a person may not be asked for
  // again, which depends on whose step this is.
  const same = ctl.absorb(only, mind, { kind: "custody", facts: 0 });
  const command = ctl.decide(only, same);
  return command.kind === "act" && command.op === op.index;
}

/**
 * Whether the part would run its inner step `at` right after a lost reply that
 * may have made what the step makes. All that rests under it was made before.
 */
function runsAfterLostReply(
  ctl: Controller,
  compiled: Compiled,
  mind: Mind,
  op: CompiledOperator,
  at: number,
): boolean {
  const only = innerGoalsOf(compiled, op)[at] as Compiled;
  const under =
    bits(only.goal).reduce((out, f) => out | (compiled.below[f] as number), 0) &
    ~only.goal;
  const after = ctl.absorb(
    only,
    { ...mind, held: mind.held | under, absent: mind.absent & ~under },
    { kind: "act", op: op.index, outcome: DEFECT },
  );
  return runsInside(ctl, compiled, after, op, at);
}

/** The part is about to run a step whose effect stands, or will come to. */
function repeatsInside(
  ctl: Controller,
  compiled: Compiled,
  config: Config,
  op: CompiledOperator,
): boolean {
  return op.inside.some(
    ({ establishes, madeBefore }, at) =>
      ((config.world & establishes) === establishes &&
        runsInside(ctl, compiled, config.mind, op, at)) ||
      (madeBefore && runsAfterLostReply(ctl, compiled, config.mind, op, at)),
  );
}

/**
 * The attempt took effect while an earlier one may still land. Under the same
 * key the provider treats both as one write; under a new key they are two.
 * A person's step is given no key by the interpreter, so each attempt is a new
 * write, and so is a person's step inside a part.
 */
function overtake(
  ctl: Controller,
  compiled: Compiled,
  config: Config,
  op: CompiledOperator,
): Config {
  const bit = 1 << op.index;
  if ((config.late & bit) === 0) return config;
  const keyed =
    !op.human &&
    !op.inside.some(
      ({ human }, at) =>
        human && runsInside(ctl, compiled, config.mind, op, at),
    );
  return keyed && (config.mind.unsettled & bit) !== 0
    ? withoutLate(config, bit)
    : { ...config, overtaken: config.overtaken | bit };
}

function applyToWorld(
  compiled: Compiled,
  config: Config,
  op: CompiledOperator,
  replyLost: boolean,
): { readonly config: Config; readonly duplicate: boolean } {
  const duplicate =
    !op.idempotent && (config.world & op.establishes) === op.establishes;
  const withoutConsumed = config.world & ~op.consumes;
  // A value that lived only in the lost reply is held by nobody, and neither
  // is anything that rests on it.
  let gained = op.establishes;
  let residue = config.residue;
  // Inputs spent behind a lost reply were removed without the controller seeing it.
  let stale = config.stale;
  if (replyLost) {
    stale |= config.world & op.consumes;
    let gone = 0;
    for (const f of bits(op.establishes & ~compiled.discoverable)) {
      gone |= compiled.above[f] as number;
    }
    gained &= ~gone;
    if (op.leavesResidue) residue |= 1 << op.index;
  }
  return {
    duplicate,
    config: refuseLate(compiled, {
      ...config,
      world: withoutConsumed | gained,
      stale: stale & ~gained,
      residue,
    }),
  };
}

/**
 * Every lost write landing now. It lands on top of itself only where a later
 * attempt of the same operator already took effect and that effect still holds.
 */
function landings(compiled: Compiled, config: Config): Successor[] {
  return bits(config.late).map((index) => {
    const op = compiled.operators[index] as CompiledOperator;
    const applied = applyToWorld(compiled, config, op, true);
    const overtaken = (config.overtaken & (1 << index)) !== 0;
    const twice =
      applied.duplicate ||
      op.inside.some(
        ({ establishes, human }) =>
          human && (config.world & establishes) === establishes,
      );
    return {
      label: `${op.id}: the effect of a lost reply lands late`,
      // The lost reply was the fault; this is the rest of it.
      fault: false,
      config: withoutLate(applied.config, 1 << index),
      ...(overtaken && twice ? { duplicate: op.id } : {}),
    };
  });
}

/** A probe tells the truth. */
function answer(
  ctl: Controller,
  compiled: Compiled,
  config: Config,
  fact: number,
): Successor {
  const holds = (config.world & (1 << fact)) !== 0;
  const result = holds ? "held" : "absent";
  return {
    label: `probe ${compiled.factNames[fact]}: ${result}`,
    fault: false,
    config: learn(
      ctl,
      compiled,
      probed(compiled, config, fact, holds),
      { kind: "probe", fact, result },
      holds ? 1 << fact : 0,
    ),
  };
}

/** How often the part each operator stands for may go on after it gave up. */
function goesOnOf({ operators }: Compiled): readonly number[] {
  const often = operators.map((op) => {
    const elsewhere = operators.some(
      (other) =>
        other.index !== op.index && (other.establishes & op.establishes) !== 0,
    );
    return op.order !== null && elsewhere ? op.steps - 1 : 0;
  });
  return often.some((count) => count > 0) ? often : [];
}

/** A part that gave up goes on with the steps it has left. Those have spent no attempt. */
function goingOn(config: Config): Successor[] {
  const { mind, goesOn } = config;
  if (
    mind.terminal !== null ||
    config.begun !== null ||
    config.other !== null
  ) {
    return [];
  }
  return goesOn.flatMap((left, index) => {
    const bit = 1 << index;
    if (left === 0 || (mind.blocked & bit) === 0) return [];
    return [
      {
        label: "a part that gave up goes on with the steps it has left",
        fault: false,
        config: {
          ...config,
          goesOn: goesOn.with(index, left - 1),
          mind: {
            ...mind,
            blocked: mind.blocked & ~bit,
            attempts: mind.attempts.with(index, 0),
          },
        },
      },
    ];
  });
}

function successors(
  ctl: Controller,
  compiled: Compiled,
  reads: Reads,
  config: Config,
  decided: Command,
  callers: Callers | null,
): Successor[] {
  if (config.begun !== null && callers !== null && decided.kind === "act") {
    const op = compiled.operators[decided.op] as CompiledOperator;
    return inFlight(ctl, compiled, config, op, config.begun, callers);
  }
  const out: Successor[] = landings(compiled, config);
  if (callers !== null) out.push(...otherMoves(compiled, config, callers));
  const command = stepFor(compiled, reads, config, decided);
  if (command === decided) out.push(...drops(compiled, reads, config, decided));
  if (config.invalidations > 0) {
    for (const v of bits(config.world & compiled.volatile)) {
      const lost = (compiled.above[v] as number) & config.world;
      out.push({
        label: `the environment removes ${compiled.factNames[v]}`,
        fault: true,
        config: refuseLate(compiled, {
          ...config,
          world: config.world & ~lost,
          stale: config.stale | lost,
          invalidations: config.invalidations - 1,
        }),
      });
    }
  }
  if (command.kind === "lost") {
    out.push(reportLost(ctl, compiled, config, command.fact));
    return out;
  }
  if (command.kind === "probe") {
    const f = command.fact;
    const answered = answer(ctl, compiled, config, f);
    const foundAgain = command !== decided && (config.world & (1 << f)) !== 0;
    out.push({ ...answered, foundAgain });
    if (foundAgain && config.invalidations > 0) {
      out.push({
        foundAgain,
        label: `${answered.label}, and the vault drops it again`,
        fault: true,
        config: {
          ...dropped(compiled, answered.config, f),
          droppedAgain: f,
        },
      });
    }
    out.push({
      label: `probe ${compiled.factNames[f]}: error`,
      fault: true,
      config: learn(ctl, compiled, config, {
        kind: "probe",
        fact: f,
        result: "error",
      }),
    });
    return out;
  }
  if (command.kind !== "act") return out;

  const op = compiled.operators[command.op] as CompiledOperator;
  if (callers === null || op.human) {
    out.push(...replies(ctl, compiled, config, op));
  } else {
    out.push({
      label: `${op.id}: a caller begins it`,
      fault: false,
      config: { ...config, begun: { called: false, left: LEASE_MS } },
    });
  }
  return out;
}

/** A call was made and its reply never reached the journal. */
function lostReply(
  ctl: Controller,
  compiled: Compiled,
  config: Config,
  op: CompiledOperator,
  tag: string,
  outcome: number,
): Successor[] {
  const ready = (config.world & op.requires) === op.requires;
  const observe = (base: Config): Config =>
    learn(ctl, compiled, base, { kind: "act", op: op.index, outcome });
  // A write still on its way need never land, so where one could take effect
  // this is also the case in which nothing happens. One is tracked per
  // operator: a second on its way adds no duplicate the first cannot show.
  const nothing: Successor = {
    label: `${op.id}: ${tag} (${ready ? "nothing happened yet" : "nothing happened"})`,
    fault: true,
    config: observe(
      ready ? { ...config, late: config.late | (1 << op.index) } : config,
    ),
    exercised: `${op.id}.${tag}`,
  };
  if (!ready) return [nothing];
  const applied = applyToWorld(
    compiled,
    overtake(ctl, compiled, config, op),
    op,
    true,
  );
  return [
    nothing,
    {
      label: `${op.id}: ${tag} (the effect happened)`,
      fault: true,
      config: observe(applied.config),
      exercised: `${op.id}.${tag}`,
      ...(applied.duplicate ? { duplicate: op.id } : {}),
    },
  ];
}

/** The rules two callers on one journal meet. */
interface Callers {
  readonly takesOver: (left: number) => boolean;
  readonly starts: (left: number) => boolean;
  /**
   * The journal takes an entry written for a place that is filled. Where it
   * does not, a caller that read the journal before someone else wrote to it
   * is refused, has done nothing, and need not be played.
   */
  readonly takesFilled: boolean;
}

function callersOf(ctl: Controller, options: CheckOptions): Callers | null {
  if ((options.controllers ?? 1) === 1) return null;
  const at =
    (rule: (lease: Lease, now: number) => boolean) =>
    (left: number): boolean =>
      rule({ owner: "caller", until: LEASE_MS }, LEASE_MS - left);
  const accepts = options.journal?.accepts ?? ((seq, length) => seq === length);
  const few = [0, 1, 2, 3, 4, 5, 6, 7];
  return {
    takesOver: at(ctl.takesOver ?? takesOver),
    starts: at(ctl.starts ?? starts),
    takesFilled: few.some((seq) =>
      few.some((behind) => accepts(seq, seq + behind + 1)),
    ),
  };
}

/** The moments still to come at which a rule about this lease may turn. */
function momentsAfter(left: number): number[] {
  return [1, 0, -1].filter((moment) => moment < left);
}

/** Time passes to the next moment that matters to a lease someone has. */
function timePasses(config: Config, callers: Callers): Successor[] {
  const { begun, other } = config;
  const steps = [begun, other].flatMap((call) => {
    const next = call === null ? undefined : momentsAfter(call.left)[0];
    return call === null || next === undefined ? [] : [call.left - next];
  });
  if (steps.length === 0) return [];
  const later = <C extends Begun>(call: C): C => ({
    ...call,
    left: Math.max(call.left - Math.min(...steps), -1),
  });
  return [
    {
      label: "time passes",
      fault: false,
      config: leave(
        {
          ...config,
          begun: begun && later(begun),
          other: other && later(other),
        },
        callers,
      ),
    },
  ];
}

/** Forget the other caller once it can neither make a call nor own one. */
function leave(config: Config, callers: Callers): Config {
  const { other } = config;
  if (other === null) return config;
  const matters = other.called
    ? other.left > 0
    : [other.left, ...momentsAfter(other.left)].some(callers.starts);
  return matters ? config : { ...config, other: null };
}

/** What may come of the caller the journal has moved on without. */
function otherMoves(
  compiled: Compiled,
  config: Config,
  callers: Callers,
): Successor[] {
  const { begun, other } = config;
  if (other === null) return [];
  const out = begun === null ? timePasses(config, callers) : [];
  if (other.called || !callers.starts(other.left)) return out;
  const op = compiled.operators[other.op] as CompiledOperator;
  const bit = 1 << op.index;
  const after = leave(
    { ...config, other: { ...other, called: true } },
    callers,
  );
  const start = (
    what: string,
    next: Config,
    duplicate: boolean,
  ): Successor => ({
    label: `${op.id}: the other caller makes its call (${what})`,
    fault: true,
    config: next,
    ...(duplicate ? { duplicate: op.id } : {}),
  });
  const ready = (config.world & op.requires) === op.requires;
  const old = other.key === "old";
  if (!ready || other.key === "spent") {
    return [...out, start("nothing happened", after, false)];
  }
  out.push(
    start(
      "nothing happened yet",
      {
        ...after,
        late: after.late | bit,
        overtaken: old ? after.overtaken | bit : after.overtaken,
      },
      false,
    ),
  );
  // Under the key of the attempt that had the effect, this one has no other.
  if (old || (config.world & op.establishes) !== op.establishes) {
    const applied = applyToWorld(compiled, after, op, true);
    out.push(start("the effect happened", applied.config, applied.duplicate));
  }
  return out;
}

/** What may come of a machine step between its begin entry and its end. */
function inFlight(
  ctl: Controller,
  compiled: Compiled,
  config: Config,
  op: CompiledOperator,
  begun: Begun,
  callers: Callers,
): Successor[] {
  const { other } = config;
  const ended: Config = { ...config, begun: null };
  const sameStep = other !== null && other.op === op.index;
  const out = timePasses(config, callers);
  for (const move of otherMoves(compiled, config, callers)) {
    const both = sameStep && begun.called && begun.left > 0;
    out.push(both ? { ...move, twoOwners: op.id } : move);
  }
  const lost = (base: Config): Config =>
    learn(ctl, compiled, base, { kind: "act", op: op.index, outcome: DEFECT });
  const asOther = {
    ...begun,
    op: op.index,
    key: "same",
  } as const satisfies Other;

  if (begun.called) {
    // The journal has not moved on, so it takes the reply however late it is.
    out.push(...replies(ctl, compiled, ended, op));
  } else if (callers.starts(begun.left)) {
    const both = sameStep && other.called && other.left > 0;
    out.push({
      label: `${op.id}: its caller makes the call`,
      fault: false,
      config: { ...config, begun: { ...begun, called: true } },
      ...(both ? { twoOwners: op.id } : {}),
    });
  } else {
    out.push({
      label: `${op.id}: ${DEFECT_TAG} (its caller is too late to make the call)`,
      fault: true,
      config: lost(ended),
    });
  }

  // There are two callers, so nobody comes while the other is still at work.
  if (other !== null) return out;
  if (callers.takesFilled) {
    out.push({
      label: `${op.id}: a second caller that read the same journal begins it too`,
      fault: true,
      config: leave(
        { ...config, other: { ...asOther, called: false, left: LEASE_MS } },
        callers,
      ),
    });
  }
  if (callers.takesOver(begun.left)) {
    const label = `${op.id}: a second caller takes it over`;
    const left = leave({ ...ended, other: asOther }, callers);
    if (begun.called) {
      for (const next of lostReply(
        ctl,
        compiled,
        left,
        op,
        DEFECT_TAG,
        DEFECT,
      )) {
        out.push({ ...next, label: `${label}, ${next.label}` });
      }
    } else {
      out.push({ label, fault: true, config: lost(left) });
    }
  }
  return out;
}

/** Everything a call of this step can come to, for the caller that made it. */
function replies(
  ctl: Controller,
  compiled: Compiled,
  config: Config,
  op: CompiledOperator,
): Successor[] {
  const out: Successor[] = [];
  const ready = (config.world & op.requires) === op.requires;
  const observe = (base: Config, outcome: number, stored = 0): Config =>
    learn(ctl, compiled, base, { kind: "act", op: op.index, outcome }, stored);
  op.outcomes.forEach((outcome, index) => {
    switch (outcome.kind) {
      case "established": {
        if (!ready) return;
        const applied = applyToWorld(
          compiled,
          overtake(ctl, compiled, config, op),
          op,
          false,
        );
        out.push({
          label: `${op.id}: ${outcome.tag}`,
          fault: false,
          config: observe(
            settleKey(applied.config, 1 << op.index, "spent"),
            index,
            op.establishes,
          ),
          exercised: `${op.id}.${outcome.tag}`,
          ...(applied.duplicate ? { duplicate: op.id } : {}),
        });
        return;
      }
      case "invalidates":
        // Outcome reports are truthful: only when a named fact is really gone.
        if ((outcome.facts & ~config.world) === 0) return;
        out.push({
          label: `${op.id}: ${outcome.tag}`,
          fault: false,
          config: observe(config, index),
          exercised: `${op.id}.${outcome.tag}`,
        });
        return;
      case "unsure":
        out.push(...lostReply(ctl, compiled, config, op, outcome.tag, index));
        return;
      default:
        out.push({
          label: `${op.id}: ${outcome.tag}`,
          fault: true,
          config: observe(config, index),
          exercised: `${op.id}.${outcome.tag}`,
        });
    }
  });
  out.push(...lostReply(ctl, compiled, config, op, DEFECT_TAG, DEFECT));
  return out;
}

/** What a helpful world answers: success when it can, the truth when it cannot. */
function cooperativeSuccessor(
  ctl: Controller,
  compiled: Compiled,
  config: Config,
  command: Step,
): Successor | null {
  if (command.kind === "lost") {
    return reportLost(ctl, compiled, config, command.fact);
  }
  if (command.kind === "probe") {
    return answer(ctl, compiled, config, command.fact);
  }
  if (command.kind !== "act") return null;
  const op = compiled.operators[command.op] as CompiledOperator;
  const ready = (config.world & op.requires) === op.requires;
  const index = ready
    ? op.outcomes.findIndex((outcome) => outcome.kind === "established")
    : op.outcomes.findIndex(
        (outcome) =>
          outcome.kind === "invalidates" &&
          (outcome.facts & ~config.world) !== 0,
      );
  const applied = ready
    ? applyToWorld(compiled, overtake(ctl, compiled, config, op), op, false)
        .config
    : config;
  return {
    label: `${op.id}: ${index < 0 ? DEFECT_TAG : (op.outcomes[index] as CompiledOutcome).tag}`,
    fault: false,
    config: learn(
      ctl,
      compiled,
      applied,
      { kind: "act", op: op.index, outcome: index < 0 ? DEFECT : index },
      ready ? op.establishes : 0,
    ),
  };
}

function lower(next: readonly number[], prev: readonly number[]): boolean {
  for (let i = 0; i < prev.length; i += 1) {
    const a = next[i] as number;
    const b = prev[i] as number;
    if (a < b) return true;
    if (a > b) return false;
  }
  return false;
}

function endingKey(failure: Failure | null): string {
  if (failure === null) return "success";
  if (failure.kind === "terminal") return `terminal:${failure.reason}`;
  if (failure.kind === "unobservable") return `unobservable:${failure.fact}`;
  if (failure.kind === "unstable") return `unstable:${failure.facts.join("+")}`;
  return `unreachable:${failure.missing.join("+")}`;
}

/**
 * Whether success can still be had from what probes can find alone, even if
 * every single-use fact is spent first. Where this holds, no stale belief and
 * no spent input can have put success out of reach.
 */
function stillPossible(compiled: Compiled, config: Config): boolean {
  let findable = 0;
  for (const f of bits(config.world & compiled.observable)) {
    findable |= compiled.below[f] as number;
  }
  const usable = compiled.allOperators & ~config.mind.blocked;
  for (const op of compiled.operators) {
    if ((usable & (1 << op.index)) !== 0) findable &= ~op.consumes;
  }
  return plan(compiled, findable, usable) !== null;
}

export interface CooperativeRun {
  readonly status: "success" | "failed";
  readonly failure: Failure | null;
  /** Operators run, in order. */
  readonly acts: readonly string[];
  /** Facts probed, in order. */
  readonly probes: readonly string[];
  readonly cost: number;
  readonly trace: readonly string[];
  /** Facts true when the run ended. */
  readonly world: readonly string[];
}

function resolveWorld(compiled: Compiled, world: readonly string[]): number {
  let mask = 0;
  for (const name of world) {
    const index = compiled.factIndex.get(name);
    if (index === undefined) throw new Error(`unknown fact "${name}"`);
    mask |= compiled.below[index] as number;
  }
  return mask;
}

/** The run a fresh controller takes when nothing goes wrong. */
export function cooperate<F extends Facts, O extends Operators>(
  ceremony: Ceremony<F, O>,
  world: readonly string[],
  ctl: Controller = kernelController,
): CooperativeRun {
  const compiled = ceremony.compiled;
  let config: Config = {
    world: resolveWorld(compiled, world),
    stale: 0,
    residue: 0,
    late: 0,
    overtaken: 0,
    missing: 0,
    droppedAgain: -1,
    invalidations: 0,
    mind: startingMind(ctl, compiled, resolveWorld(compiled, world)),
    begun: null,
    other: null,
    goesOn: [],
  };
  const acts: string[] = [];
  const probes: string[] = [];
  const trace: string[] = [];
  let cost = 0;
  for (;;) {
    const command = ctl.decide(compiled, config.mind);
    if (command.kind === "succeed") {
      return {
        status: "success",
        failure: null,
        acts,
        probes,
        cost,
        trace,
        world: names(compiled, config.world),
      };
    }
    if (command.kind === "fail") {
      return {
        status: "failed",
        failure: command.failure,
        acts,
        probes,
        cost,
        trace,
        world: names(compiled, config.world),
      };
    }
    if (command.kind === "probe") {
      probes.push(compiled.factNames[command.fact] as string);
    } else {
      const op = compiled.operators[command.op] as CompiledOperator;
      acts.push(op.id);
      cost += op.cost;
    }
    const next = cooperativeSuccessor(
      ctl,
      compiled,
      config,
      command,
    ) as Successor;
    trace.push(next.label);
    config = next.config;
  }
}

class Search {
  readonly ids = new Map<string, number>();
  readonly parents: number[] = [];
  readonly labels: string[] = [];
  readonly queue: Config[] = [];
  readonly extras: number[] = [];

  enqueue(
    config: Config,
    parent: number,
    label: string,
    extra: number,
  ): number {
    const key = `${extra}#${configKey(config)}`;
    const existing = this.ids.get(key);
    if (existing !== undefined) return existing;
    const id = this.parents.length;
    this.ids.set(key, id);
    this.parents.push(parent);
    this.labels.push(label);
    this.queue.push(config);
    this.extras.push(extra);
    return id;
  }

  trace(id: number, last?: string): string[] {
    const lines: string[] = [];
    for (let at = id; at >= 0; at = this.parents[at] as number) {
      lines.push(this.labels[at] as string);
    }
    lines.reverse();
    if (last !== undefined) lines.push(last);
    return lines;
  }
}

function capBudgets(compiled: Compiled, cap: number): Compiled {
  return {
    ...compiled,
    probeAttempts: Math.min(compiled.probeAttempts, cap),
    operators: compiled.operators.map((op) => ({
      ...op,
      attempts: Math.min(op.attempts, cap),
    })),
  };
}

export function check<F extends Facts, O extends Operators>(
  ceremony: Ceremony<F, O>,
  options: CheckOptions = {},
): CheckResult {
  const attempts = options.attempts ?? 2;
  const ctl = options.controller ?? kernelController;
  const compiled = capBudgets(ceremony.compiled, attempts);
  const reads = readsOf(ceremony);
  const callers = callersOf(ctl, options);
  const invalidations = options.invalidations ?? 1;
  const faultBound = options.faults ?? 1;
  const faultDepth = options.faultDepth ?? null;
  const maxStates = options.maxStates ?? 1_000_000;
  const worlds =
    options.worlds === undefined
      ? startingWorlds(compiled)
      : options.worlds.map((world) => resolveWorld(compiled, world));
  const goesOn = goesOnOf(compiled);
  const initial = (world: number): Config => ({
    world,
    stale: 0,
    residue: 0,
    late: 0,
    overtaken: 0,
    missing: 0,
    droppedAgain: -1,
    invalidations,
    mind: startingMind(ctl, compiled, world),
    begun: null,
    other: null,
    goesOn,
  });

  const violations = new Map<Property, Violation>();
  const report = (
    search: Search,
    property: Property,
    message: string,
    id: number,
    last?: string,
  ): void => {
    if (!violations.has(property)) {
      violations.set(property, {
        property,
        message,
        trace: search.trace(id, last),
      });
    }
  };

  // Pass 1: every environment the declarations allow.
  const all = new Search();
  const reportDuplicate = (op: string, id: number, last: string): void =>
    report(
      all,
      "no-duplicate-effect",
      `${op} is not idempotent and its effect landed on top of itself`,
      id,
      last,
    );
  const endings = new Map<
    string,
    { failure: Failure | null; count: number; first: number }
  >();
  const used = new Set<number>();
  const seen = new Set<string>();
  // Faults are counted only where they are bounded. A step past the bound is no
  // part of any run explored, so nothing it would show is recorded.
  const faultsAfter = (next: Successor, soFar: number): number =>
    faultDepth !== null && next.fault ? soFar + 1 : soFar;
  const withinDepth = (
    successors: readonly Successor[],
    soFar: number,
  ): readonly Successor[] =>
    faultDepth === null
      ? successors
      : successors.filter((next) => faultsAfter(next, soFar) <= faultDepth);
  let transitions = 0;
  let complete = true;
  for (const world of worlds) {
    all.enqueue(initial(world), -1, `start with ${show(compiled, world)}`, 0);
  }
  for (let id = 0; id < all.queue.length; id += 1) {
    if (all.ids.size > maxStates) {
      complete = false;
      break;
    }
    const config = all.queue[id] as Config;
    const mind = config.mind;
    const faultsSoFar = all.extras[id] as number;

    const falselyHeld = mind.held & ~config.world & ~config.stale;
    const falselyAbsent = mind.absent & compiled.observable & config.world;
    if (falselyHeld !== 0) {
      report(
        all,
        "belief-sound",
        `the controller believes ${show(compiled, falselyHeld)} with no reason to`,
        id,
      );
    }
    if (falselyAbsent !== 0) {
      report(
        all,
        "belief-sound",
        `the controller believes ${show(compiled, falselyAbsent)} is missing while it holds`,
        id,
      );
    }

    const command = ctl.decide(compiled, mind);
    const step = stepFor(compiled, reads, config, command);
    if (step.kind !== "succeed") {
      for (const next of goingOn(config)) {
        transitions += 1;
        all.enqueue(next.config, id, next.label, faultsSoFar);
      }
    }
    if (step.kind === "succeed" || step.kind === "fail") {
      // A run that has ended keeps nobody from a call it still means to make.
      for (const next of withinDepth(
        [
          ...landings(compiled, config),
          ...(callers === null ? [] : otherMoves(compiled, config, callers)),
        ],
        faultsSoFar,
      )) {
        if (next.duplicate !== undefined) {
          reportDuplicate(next.duplicate, id, next.label);
        }
      }
      const failure = step.kind === "fail" ? step.failure : null;
      if (failure === null && (mind.held & compiled.goal) !== compiled.goal) {
        report(
          all,
          "success-sound",
          `success declared without ${show(compiled, compiled.goal & ~mind.held)}`,
          id,
        );
      }
      if ((config.residue & ~mind.residue) !== 0) {
        report(
          all,
          "residue-accounted",
          "the run may have left a resource behind and does not say so",
          id,
        );
      }
      const key = endingKey(failure);
      const ending = endings.get(key);
      if (ending === undefined) {
        endings.set(key, { failure, count: 1, first: id });
      } else {
        ending.count += 1;
      }
      // Success hands on the goal's values, and one of them may be missing.
      for (const next of withinDepth(
        drops(compiled, reads, config, step),
        faultsSoFar,
      )) {
        transitions += 1;
        all.enqueue(
          next.config,
          id,
          next.label,
          faultsAfter(next, faultsSoFar),
        );
      }
      continue;
    }

    if (step.kind === "act") {
      const op = compiled.operators[step.op] as CompiledOperator;
      used.add(op.index);
      if ((mind.held & op.requires) !== op.requires) {
        report(
          all,
          "precondition",
          `${op.id} runs without ${show(compiled, op.requires & ~mind.held)}`,
          id,
          `${op.id} is about to run`,
        );
      }
      if (repeatsInside(ctl, compiled, config, op)) {
        report(
          all,
          "no-duplicate-effect",
          `${op.id} runs a step inside it that is not idempotent while the effect of that step stands or may stand`,
          id,
          `${op.id} is about to run`,
        );
      }
      if (
        op.order !== null &&
        planToGo(compiled, mind)?.steps.includes(op.index) !== true
      ) {
        report(
          all,
          "terminates",
          `${op.id} runs though the plan to go does without it, so a step inside it need not lower the ranking measure`,
          id,
          `${op.id} is about to run`,
        );
        if (op.order.spends) {
          report(
            all,
            "belief-sound",
            `${op.id} runs though the plan to go does without it, so a write lost inside it may bring back what a step inside it has spent`,
            id,
            `${op.id} is about to run`,
          );
        }
      }
    }

    const before = rank(compiled, mind);
    for (const next of withinDepth(
      successors(ctl, compiled, reads, config, command, callers),
      faultsSoFar,
    )) {
      transitions += 1;
      if (next.exercised !== undefined) seen.add(next.exercised);
      if (next.config.mind !== mind) {
        const after = rank(compiled, next.config.mind);
        // Finding a missing value again teaches nothing new. The command it was
        // fetched for comes next, so the measure need only not rise.
        const falls = next.foundAgain
          ? !lower(before, after)
          : lower(after, before);
        if (!falls) {
          report(
            all,
            "terminates",
            `this step does not lower the ranking measure (${before.join(",")} to ${after.join(",")})`,
            id,
            next.label,
          );
        }
      }
      if (next.duplicate !== undefined) {
        reportDuplicate(next.duplicate, id, next.label);
      }
      if (next.twoOwners !== undefined) {
        report(
          all,
          "one-owner",
          `a call of ${next.twoOwners} starts while the step is in flight under another caller's lease`,
          id,
          next.label,
        );
      }
      all.enqueue(next.config, id, next.label, faultsAfter(next, faultsSoFar));
    }
  }

  // Pass 2: after at most `faults` things go wrong, a cooperating world must
  // still reach success wherever success is still possible.
  const few = new Search();
  const cooperation = new Map<string, boolean>();
  const cooperates = (start: Config): boolean => {
    const path: string[] = [];
    // One caller finishes what was begun, and the other stays away.
    let config: Config = { ...start, begun: null, other: null };
    let verdict: boolean;
    for (;;) {
      const key = configKey(config);
      const known = cooperation.get(key);
      if (known !== undefined) {
        verdict = known;
        break;
      }
      path.push(key);
      const step = stepFor(
        compiled,
        reads,
        config,
        ctl.decide(compiled, config.mind),
      );
      if (step.kind === "succeed" || step.kind === "fail") {
        verdict = step.kind === "succeed";
        break;
      }
      config = (cooperativeSuccessor(ctl, compiled, config, step) as Successor)
        .config;
    }
    for (const key of path) cooperation.set(key, verdict);
    return verdict;
  };
  for (const world of worlds) {
    few.enqueue(initial(world), -1, `start with ${show(compiled, world)}`, 0);
  }
  for (let id = 0; id < few.queue.length; id += 1) {
    if (few.ids.size > maxStates) {
      complete = false;
      break;
    }
    const config = few.queue[id] as Config;
    const faults = few.extras[id] as number;
    const command = ctl.decide(compiled, config.mind);
    const step = stepFor(compiled, reads, config, command);
    const ended = step.kind === "succeed" || step.kind === "fail";
    if (!ended && stillPossible(compiled, config) && !cooperates(config)) {
      report(
        few,
        "recoverable",
        "success was still possible, yet a cooperating world does not reach it from here",
        id,
        "from here every step succeeds or reports the truth, and the run still fails",
      );
    }
    if (step.kind !== "succeed") {
      for (const next of goingOn(config)) {
        few.enqueue(next.config, id, next.label, faults);
      }
    }
    for (const next of ended
      ? drops(compiled, reads, config, command)
      : successors(ctl, compiled, reads, config, command, callers)) {
      const after = faults + (next.fault ? 1 : 0);
      if (after > faultBound) continue;
      few.enqueue(next.config, id, next.label, after);
    }
  }

  const outcomesUnseen: string[] = [];
  for (const op of compiled.operators) {
    for (const outcome of op.outcomes) {
      if (!seen.has(`${op.id}.${outcome.tag}`)) {
        outcomesUnseen.push(`${op.id}.${outcome.tag}`);
      }
    }
  }
  return {
    ceremony: ceremony.id,
    complete,
    states: all.ids.size + few.ids.size,
    transitions,
    initialWorlds: worlds.length,
    bounds: {
      invalidations,
      faults: faultBound,
      attempts,
      faultDepth,
      controllers: options.controllers ?? 1,
    },
    violations: [...violations.values()],
    endings: [...endings.entries()]
      .map(([key, ending]) => ({
        status:
          ending.failure === null ? ("success" as const) : ("failed" as const),
        key,
        failure: ending.failure,
        count: ending.count,
        trace: all.trace(ending.first),
      }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    operatorsUsed: compiled.operators
      .filter((op) => used.has(op.index))
      .map((op) => op.id),
    operatorsUnused: compiled.operators
      .filter((op) => !used.has(op.index))
      .map((op) => op.id),
    outcomesUnseen,
  };
}
