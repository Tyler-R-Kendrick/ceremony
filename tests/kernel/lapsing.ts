/**
 * Runs whose token is good for ten minutes only, driven by callers that die at any
 * of their writes. Hours pass before the next one comes. The world here knows
 * when the token ends, and its probes tell the truth.
 *
 * The tests in tests/kernel/ keep the run in memory, and those in
 * tests/kernel-store/ in a real store.
 */
import { z } from "zod";
import {
  advance,
  bits,
  decide,
  defineCeremony,
  established,
  fact,
  of,
  operator,
  replay,
  type Ceremony,
  type HumanAnswer,
  type Journal,
  type JournalEntry,
  type RunStatus,
  type Vault,
} from "../../src/kernel/index.js";
import { saysOver } from "./dying.js";
import type { Death } from "./world.js";

const MINUTE = 60_000;
/** How long a token is good for. */
const LIFE = 10 * MINUTE;
/** Longer than a lease and much longer than a token lasts. */
export const HOURS = 3 * 60 * MINUTE;
/** Longer than a lease. A token outlasts a few of these. */
export const SOON = 2 * MINUTE;

/** Which token it is, and until when it is good. */
const tokenSchema = z.object({ text: z.string(), until: z.number() });
type Token = Readonly<z.infer<typeof tokenSchema>>;
const isToken = (value: unknown): value is Token =>
  typeof value === "object" && value !== null && "until" in value;

const seen = <V>(description: string, schema: z.ZodType<V>) =>
  fact({
    description,
    value: of<V>(schema),
    observable: true,
    discoverable: true,
  });
const step = {
  description: "",
  idempotent: true,
  attempts: 9,
} as const;
const page = {
  title: "Go on",
  body: "May we go on?",
  actions: [{ id: "ok", label: "OK", outcome: "done", emphasis: "primary" }],
} as const;
const budgets = { probeAttempts: 9, staleReports: 9 };

/**
 * One step gives the token, the account it is for, and a secret no probe can
 * check. The account does not end.
 */
const issue = operator({
  ...step,
  establishes: ["token", "account", "secret"],
  actor: "machine",
  outcomes: { done: established("") },
});
const issued = {
  token: seen("A token that is good.", tokenSchema),
  account: seen("The account is known.", z.string()),
  secret: fact({ description: "Its secret is held.", value: of<string>() }),
};

const ceremonies = {
  /** A machine step ends the run. */
  "a step": defineCeremony({
    ...budgets,
    id: "a-step",
    title: "a step",
    facts: issued,
    operators: { issue },
    goal: ["account", "token"],
  }),
  /** The answer to a page ends the run. */
  "an answer": defineCeremony({
    ...budgets,
    id: "an-answer",
    title: "an answer",
    facts: { token: issued.token },
    operators: {
      approve: operator({
        ...step,
        establishes: ["token"],
        actor: "human",
        interface: page,
        outcomes: { done: established("") },
      }),
    },
    goal: ["token"],
  }),
  /** Another machine step comes after the one that gives the token. */
  "a step before another": defineCeremony({
    ...budgets,
    id: "two-steps",
    title: "two steps",
    facts: { ...issued, report: seen("The report is sent.", z.string()) },
    operators: {
      issue,
      send: operator({
        ...step,
        requires: ["token"],
        establishes: ["report"],
        actor: "machine",
        outcomes: { done: established("") },
      }),
    },
    goal: ["report", "token"],
  }),
  /** A page is opened after the step that gives the token. */
  "a step before a page": defineCeremony({
    ...budgets,
    id: "step-and-page",
    title: "a step and a page",
    facts: { ...issued, consent: seen("They have agreed.", z.string()) },
    operators: {
      issue,
      ask: operator({
        ...step,
        requires: ["token"],
        establishes: ["consent"],
        actor: "human",
        interface: page,
        outcomes: { done: established("") },
      }),
    },
    goal: ["consent", "token"],
  }),
} as unknown as Readonly<Record<string, Ceremony>>;

export interface Flow {
  readonly ceremony: Ceremony;
  /** There is a token before the run begins, and only a probe can tell. */
  readonly found?: true;
}
export const flows: Readonly<Record<string, Flow>> = {
  ...Object.fromEntries(
    Object.entries(ceremonies).map(([name, ceremony]) => [name, { ceremony }]),
  ),
  "a probe": { ceremony: ceremonies["a step"]!, found: true },
};

/** Where a run is kept. Each call opens it as another process does. */
export interface Place {
  readonly journal: () => Journal;
  readonly vault: () => Vault;
  /** For a journal with a lease of its own: the time of the dead caller's passes. */
  readonly leaseEnds?: () => Promise<void>;
}

/** What a dead caller has left. */
export type Left =
  /** What it got is staged, and the journal does not say so. */
  | "staged"
  /** The journal says so, and the changes are not all made. */
  | "journaled"
  /** All of that is done, and the run is in the middle of something else. */
  | "on its way"
  /** A page is open. It waits for a person, as if nobody had died. */
  | "a page"
  /** The run needs nothing more, and its journal does not say that it is over. */
  | "all done"
  /** The journal says that the run is over: only its answer was not given. */
  | "over"
  /** It had not come that far. */
  | "nothing yet";

export interface Ended {
  readonly status: RunStatus["status"];
  /** What each caller that died left. */
  readonly left: readonly Left[];
  /** Goal facts told to hold that do not, and that somebody had to look at. */
  readonly wrong: readonly string[];
  /** How often, at a death, the vault or a stage had a token that ended before
   * anybody else came. */
  readonly lapsed: number;
  /** Every token that was given, the one there was at the start included. */
  readonly tokens: readonly Token[];
  /** What the vault has at the end. */
  readonly kept: Readonly<Record<string, unknown>>;
  /** Questions to the probes, and how many came after the last death. */
  readonly probes: readonly string[];
  readonly probesSince: number;
}

export interface Lapse extends Place {
  readonly flow: Flow;
  readonly dies?: readonly Death[];
  /** What time passes when a caller has died. */
  readonly passes?: number;
  /**
   * How many questions to the probes fail, from the first death that left
   * something on.
   */
  readonly fails?: number;
}

/** Drives one run to its end. Whoever comes after a death lives, or dies in turn. */
export async function lapse(at: Lapse): Promise<Ended> {
  const { flow, dies = [], passes = HOURS } = at;
  const { compiled } = flow.ceremony;
  const goal = bits(compiled.goal).map((f) => compiled.factNames[f] as string);
  const observable = goal.filter(
    (name) => flow.ceremony.facts[name]?.observable,
  );
  let clock = 1_000_000;
  let writes = 0;
  let died = 0;
  let dead = false;
  let failing = 0;
  let lapsed = 0;
  let since = 0;
  const tokens: Token[] = [];
  const probes: string[] = [];
  const left: Left[] = [];
  const world: Record<string, unknown> = {};
  /**
   * Goal facts that the callers of now know from a dead one. They are to be
   * looked at before the run is said to be over.
   */
  let owed = new Set<string>();
  const sees = (name: string): void => {
    owed.delete(name);
  };

  const holds = (name: string): boolean => {
    const value = world[name];
    return value !== undefined && (!isToken(value) || clock < value.until);
  };
  const newToken = (): Token => {
    const token = { text: `token ${tokens.length + 1}`, until: clock + LIFE };
    tokens.push(token);
    world.token = token;
    return token;
  };
  if (flow.found) {
    newToken();
    world.account = "me";
  }

  const alive = (): void => {
    if (dead) throw new Error("the caller died");
  };
  const read = async <T>(make: () => Promise<T>): Promise<T> => {
    alive();
    return make();
  };
  const write = async <T>(make: () => Promise<T>): Promise<T> => {
    alive();
    const death = dies[died];
    if (writes === death?.at) {
      dead = true;
      died += 1;
      if (!death.made) alive();
    }
    writes += 1;
    const answer = await make();
    alive();
    return answer;
  };
  const vault: Vault = {
    get: (name) => read(() => at.vault().get(name)),
    version: (name) => read(() => at.vault().version(name)),
    put: (name, value, over) => write(() => at.vault().put(name, value, over)),
    delete: (name, over) => write(() => at.vault().delete(name, over)),
  };
  const through = (open: () => Pick<Journal, "read" | "append">) => ({
    read: () => read(() => open().read()),
    append: (entry: JournalEntry) => write(() => open().append(entry)),
  });
  const journal: Journal = {
    ...through(at.journal),
    ...(at.leaseEnds && {
      hold: async (owner: string) => {
        const held = await read(async () => at.journal().hold!(owner));
        if (held === undefined) return undefined;
        const { ended } = held;
        return {
          journal: through(() => held.journal),
          renew: () => read(held.renew),
          ...(ended && { ended: () => write(ended) }),
          // The dead give nothing up.
          release: async () => (dead ? undefined : held.release()),
        };
      },
    }),
  };

  const probe = (name: string) => async () => {
    alive();
    probes.push(name);
    since += 1;
    if (failing > 0) {
      failing -= 1;
      throw new Error("the provider does not answer");
    }
    sees(name);
    return holds(name) ? { held: true, value: world[name] } : { held: false };
  };
  const adapters = {
    probes: Object.fromEntries(
      Object.keys(flow.ceremony.facts).map((name) => [name, probe(name)]),
    ),
    operators: {
      issue: async () => {
        alive();
        const token = newToken();
        world.account = "me";
        for (const name of ["token", "account"]) sees(name);
        const secret = `secret of ${token.text}`;
        return { outcome: "done", values: { token, account: "me", secret } };
      },
      send: async () => {
        alive();
        world.report = "sent";
        sees("report");
        return { outcome: "done", values: { report: "sent" } };
      },
    },
  };

  /** Whether there is a stage at this place with something that was given. */
  const hasGiven = async (place: string): Promise<boolean> => {
    const stage = (await at.vault().get(place)) as
      { readonly values: Readonly<Record<string, unknown>> } | undefined;
    return stage !== undefined && Object.keys(stage.values).length > 0;
  };
  const isStagedAhead = async (
    last: JournalEntry | undefined,
  ): Promise<boolean> => {
    if (last?.kind !== "begin" || last.work.kind !== "act") return false;
    const place = `#staged:run:${last.work.operator}:${last.seq}`;
    const listed = await at.vault().get(place);
    const owners = Array.isArray(listed) ? listed : [last.lease?.owner];
    for (const owner of owners) {
      if (await hasGiven(`${place}:${String(owner)}`)) return true;
    }
    return false;
  };
  const leftNow = async (): Promise<Left> => {
    const entries = await at.journal().read();
    const last = entries.findLast(({ kind }) => kind !== "claim");
    if (await isStagedAhead(last)) return "staged";
    if (last?.kind === "end" && last.stage && (await hasGiven(last.stage))) {
      return "journaled";
    }
    if (entries.length === 0) return "nothing yet";
    if (saysOver(entries.at(-1))) return "over";
    const mind = replay(compiled, entries);
    if (mind.pending?.kind === "act") {
      const op = compiled.operators[mind.pending.op];
      if (op?.human) return "a page";
    }
    if (mind.pending === null && decide(compiled, mind).kind === "succeed") {
      return "all done";
    }
    return observable.some(
      (name) => (mind.held & (1 << compiled.factIndex.get(name)!)) !== 0,
    )
      ? "on its way"
      : "nothing yet";
  };
  /** The caller is gone. Time passes until the next one comes. */
  const buried = async (): Promise<void> => {
    const state = await leftNow();
    left.push(state);
    // Where the run is over or waits, whoever comes next need not look at what
    // the dead caller had made or looked at itself.
    if (state !== "a page" && state !== "over") owed = new Set(observable);
    since = 0;
    if (state !== "nothing yet" && at.fails) failing = at.fails;
    const before = holds("token");
    await at.leaseEnds?.();
    clock += passes;
    if (state !== "nothing yet" && before && !holds("token")) lapsed += 1;
    dead = false;
    writes = 0;
  };

  let answer: HumanAnswer | undefined;
  for (let turn = 0; ; turn += 1) {
    if (turn >= 30) throw new Error("the run does not end");
    const before = died;
    let status: RunStatus | undefined;
    try {
      status = await advance(
        flow.ceremony,
        {
          runId: "run",
          journal,
          vault,
          now: () => clock,
          adapters: adapters as never,
        },
        answer,
      );
    } catch (error) {
      // Only a caller that has just died may fail.
      if (died === before) throw error;
    }
    if (died > before) {
      // Nobody heard what it said, and the answer it was given is lost.
      await buried();
      answer = undefined;
      continue;
    }
    if (status === undefined) throw new Error("it neither died nor answered");
    if (status.status === "awaiting") {
      const { requestId, operator: op } = status.request;
      const values =
        op === "approve"
          ? { token: newToken() }
          : { consent: (world.consent = "yes") };
      for (const name of Object.keys(values)) sees(name);
      answer = { requestId, action: "ok", values };
      continue;
    }
    if (status.status !== "success" && status.status !== "failed") {
      throw new Error(`the run is ${status.status}`);
    }
    const kept: Record<string, unknown> = {};
    for (const name of Object.keys(flow.ceremony.facts)) {
      const value = await at.vault().get(name);
      if (value !== undefined) kept[name] = value;
    }
    return {
      status: status.status,
      left,
      wrong:
        status.status === "success"
          ? [...owed].filter((name) => !holds(name))
          : [],
      lapsed,
      tokens,
      kept,
      probes,
      probesSince: since,
    };
  }
}

export interface Explored {
  readonly flow: string;
  readonly dies: readonly Death[];
  readonly ended: Ended;
}
export const said = ({ flow, dies }: Explored): string =>
  `${flow}: ${dies.map(({ at, made }) => `died ${made ? "after" : "before"} write ${at}`).join(", then ")}`;

/**
 * Every flow, once for every write its first caller may die at, before the write
 * and after it. For each number in `again` the next caller dies as well, at that
 * write of its own. Runs in which not all of them die are left out.
 */
export async function everyDeath(
  place: (run: string) => Place,
  how: Pick<Lapse, "passes" | "fails"> & {
    readonly again?: readonly number[];
  } = {},
): Promise<readonly Explored[]> {
  const { again = [], ...rest } = how;
  const runs: Explored[] = [];
  const seconds: readonly (readonly Death[])[] = [
    [],
    ...again.flatMap((at) => [[{ at, made: false }], [{ at, made: true }]]),
  ];
  let count = 0;
  for (const [name, flow] of Object.entries(flows)) {
    for (const made of [false, true]) {
      for (const second of seconds) {
        for (let at = 0; ; at += 1) {
          const dies = [{ at, made }, ...second];
          count += 1;
          const ended = await lapse({
            ...place(String(count)),
            ...rest,
            flow,
            dies,
          });
          if (ended.left.length === 0) break;
          if (ended.left.length === dies.length) {
            runs.push({ flow: name, dies, ended });
          }
        }
      }
    }
  }
  return runs;
}

/** How many of the runs had a caller that left this. */
export const leaving = (
  runs: readonly Explored[],
  what: Left,
  flow?: string,
): number =>
  runs.filter(
    (run) =>
      (flow === undefined || run.flow === flow) &&
      run.ended.left.includes(what),
  ).length;
