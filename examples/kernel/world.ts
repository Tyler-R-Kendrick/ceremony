/**
 * What is outside one flow: the provider it connects to, and the person who
 * does their part there. It is played from the declaration alone.
 *
 * Each step ends as one hopes, with values that are good from then on, until
 * something is in the way. A step that is given a value that is good no more
 * says so, where it declares an ending that does. `lose` takes a fact away, and
 * all that rests on it. After `turn`, a step ends another way than one hopes.
 */
import { checkValue } from "../../src/kernel/ceremony.js";
import {
  sameKept,
  type Adapters,
  type Ceremony,
  type Facts,
  type HumanAnswer,
  type OperatorDecl,
  type Operators,
} from "../../src/kernel/index.js";
import { valueOf } from "./values.js";

/** What a page sends: which action was chosen, and what was typed. */
export interface PageAnswer {
  readonly requestId?: string;
  readonly action?: string;
  readonly fields?: Readonly<Record<string, string>>;
}

type Values = Readonly<Record<string, unknown>>;

/** In which order the endings that close no way come: the telling ones first. */
const TELLING = ["invalidates", "terminal", "unsure", "retry"];

/**
 * The `turn`th of the other endings of a step. One that closes a way comes every
 * second time: a flow may have interfaces that only the ways around it show.
 */
function other(
  tags: Readonly<Record<string, readonly string[]>>,
  turn: number,
): string | undefined {
  const { blocked = [] } = tags;
  const rest = TELLING.flatMap((kind) => tags[kind] ?? []);
  const half = Math.floor(turn / 2);
  if (blocked.length === 0) return rest[turn % rest.length];
  if (rest.length === 0) return blocked[turn % blocked.length];
  return turn % 2 === 0
    ? blocked[half % blocked.length]
    : rest[half % rest.length];
}

/** The host of the harness has no GitHub App of its own. */
const NEVER = "appConfig";

/** How a step ends when everything goes well. */
function hoped(step: OperatorDecl): string {
  const [tag] =
    Object.entries(step.outcomes).find(
      ([, { effect }]) => effect.kind === "established",
    ) ?? [];
  return tag as string;
}

export class World {
  readonly #ceremony: Ceremony;
  /** What the host has stored, by fact. */
  readonly #vault: Map<string, unknown>;
  /** The values that are good now, by fact, the newest last. */
  readonly #good = new Map<string, unknown[]>();
  /** By step: how many times it was its turn to end another way. */
  readonly #turns = new Map<string, number>();
  #turned = false;
  #serial = 100;
  #run = 1;

  constructor(ceremony: Ceremony, vault: Map<string, unknown>) {
    this.#ceremony = ceremony;
    this.#vault = vault;
    this.#supply();
  }

  /** The facts that something in the world may take away. */
  get losable(): readonly string[] {
    return Object.entries(this.#ceremony.facts).flatMap(([name, fact]) =>
      fact.volatile && name !== NEVER ? [name] : [],
    );
  }

  /** Whether the flow has a step for a person. */
  get asks(): boolean {
    return Object.values(this.#ceremony.operators).some(
      ({ actor }) => actor === "human",
    );
  }

  /** A new run on what is left of the last one. */
  nextRun(): void {
    this.#run += 1;
    if (this.asks) return;
    // Nobody is asked anything, so the run itself is what may go another way.
    // The provider has forgotten what it once gave.
    for (const fact of [...this.#good.keys()]) {
      if (!this.#supplied(fact)) this.lose(fact);
    }
    this.#turned = true;
  }

  /** A new run with nothing known and nothing there but what the host is given. */
  startOver(): void {
    this.#run += 1;
    this.#turned = false;
    this.#vault.clear();
    this.#good.clear();
    this.#supply();
  }

  /** The next step that can will end another way than one hopes. */
  turn(): void {
    this.#turned = true;
  }

  lose(fact: string): void {
    this.#good.delete(fact);
    for (const [name, { requires = [] }] of Object.entries(
      this.#ceremony.facts,
    )) {
      if (requires.includes(fact) && this.#good.has(name)) this.lose(name);
    }
  }

  adapters(): Adapters<Facts, Operators> {
    return {
      probes: Object.fromEntries(
        Object.entries(this.#ceremony.facts)
          .filter(([, { observable }]) => observable)
          .map(([name, { discoverable }]) => [
            name,
            async () => {
              const stored = this.#vault.get(name);
              if (stored !== undefined && this.#isGood(name, stored)) {
                return { held: true, value: stored };
              }
              const found = discoverable
                ? this.#good.get(name)?.at(-1)
                : undefined;
              return found === undefined
                ? { held: false }
                : { held: true, value: found };
            },
          ]),
      ),
      operators: Object.fromEntries(
        Object.entries(this.#ceremony.operators)
          .filter(([, { actor }]) => actor === "machine")
          .map(([id, step]) => [
            id,
            async ({ values }: { readonly values: Values }) =>
              this.#end(id, step, values),
          ]),
      ),
    } as unknown as Adapters<Facts, Operators>;
  }

  /**
   * What the person did, as the host hears of it. A page names an action. What
   * is typed is taken where it is no secret and fits; any other value is made
   * here, by whoever the person was sent to.
   */
  async answer(id: string, page: PageAnswer): Promise<HumanAnswer | undefined> {
    const step = this.#ceremony.operators[id];
    const action = step?.interface?.actions.find(
      (candidate) => candidate.id === page.action,
    );
    const { requestId } = page;
    if (!step || !action || requestId === undefined) return undefined;
    // The kernel takes an action only where the interface offers it.
    if (action.outcome !== hoped(step)) return { requestId, action: action.id };
    const typed = Object.values(page.fields ?? {})
      .join(" ")
      .trim();
    for (const fact of step.establishes) {
      if (typed === "" || this.#ceremony.facts[fact]?.secret) continue;
      // With no value the kernel takes nothing from the answer and asks again,
      // under a new request. Each time spends one of the step's attempts.
      if (!(await this.#fits(fact, typed))) {
        return { requestId, action: action.id };
      }
    }
    const inputs = Object.fromEntries(
      step.requires.map((fact) => [fact, this.#vault.get(fact)]),
    );
    const { outcome, values } = this.#end(id, step, inputs, typed);
    return { requestId, outcome, ...(values ? { values } : {}) };
  }

  /** How `step` ends with these values, and what is true after it. */
  #end(
    id: string,
    step: OperatorDecl,
    inputs: Values,
    typed = "",
  ): { readonly outcome: string; readonly values?: Values } {
    const refused = this.#refusal(step, inputs);
    const outcome = refused ?? this.#another(id, step) ?? hoped(step);
    const effect = step.outcomes[outcome]?.effect;
    if (effect?.kind === "invalidates") {
      for (const fact of effect.facts) this.lose(fact);
    }
    if (effect?.kind !== "established") return { outcome };
    for (const fact of step.consumes ?? []) this.lose(fact);
    const values = Object.fromEntries(
      step.establishes.map((fact) => [fact, this.#make(fact, typed)]),
    );
    return { outcome, values };
  }

  /** The ending that says of a value given to the step that it is good no more. */
  #refusal(step: OperatorDecl, inputs: Values): string | undefined {
    const bad = step.requires.filter(
      (fact) => !this.#isGood(fact, inputs[fact]),
    );
    return Object.entries(step.outcomes).find(
      ([, { effect }]) =>
        effect.kind === "invalidates" &&
        effect.facts.some((fact) => bad.includes(fact)),
    )?.[0];
  }

  /**
   * Another ending than the hoped one, once after `turn`. A step takes every
   * second turn and leaves the rest to the steps after it. One that an action of
   * the interface stands for is the person's to choose.
   */
  #another(id: string, step: OperatorDecl): string | undefined {
    if (!this.#turned) return undefined;
    const offered = step.interface?.actions.map(({ outcome }) => outcome) ?? [];
    const tags: Record<string, string[]> = {};
    for (const [tag, { effect }] of Object.entries(step.outcomes)) {
      if (tag === hoped(step) || offered.includes(tag)) continue;
      (tags[effect.kind] ??= []).push(tag);
    }
    if (Object.keys(tags).length === 0) return undefined;
    const turn = this.#turns.get(id) ?? 0;
    this.#turns.set(id, turn + 1);
    if (turn % 2 === 1) return undefined;
    this.#turned = false;
    return other(tags, turn / 2);
  }

  #isGood(fact: string, value: unknown): boolean {
    return (this.#good.get(fact) ?? []).some((good) => sameKept(good, value));
  }

  #value(fact: string, typed: string): unknown {
    return valueOf(this.#ceremony.id, fact, {
      serial: this.#serial,
      run: this.#run,
      typed,
      longest: this.#ceremony.facts[fact]?.longest ?? 0,
    });
  }

  #make(fact: string, typed: string): unknown {
    this.#serial += 1;
    const value = this.#value(fact, typed);
    this.#good.set(fact, [...(this.#good.get(fact) ?? []), value]);
    return value;
  }

  /** Whether what was typed is a value of the fact and as short as it is shown. */
  async #fits(fact: string, typed: string): Promise<boolean> {
    const { value, longest = Infinity } = this.#ceremony.facts[fact] ?? {};
    // The page measures its font over these characters and lays out no other.
    if (!/^[\x20-\x7e]+$/.test(typed)) return false;
    // A login is written in letters, digits and hyphens.
    if (fact === "target" && !/^[a-zA-Z0-9-]+$/.test(typed)) return false;
    return (
      typed.length <= longest &&
      (await checkValue(value as never, this.#value(fact, typed))).ok
    );
  }

  /** No step makes it: the host is given it, or has it from before. */
  #supplied(fact: string): boolean {
    return Object.values(this.#ceremony.operators).every(
      ({ establishes }) => !establishes.includes(fact),
    );
  }

  #supply(): void {
    for (const fact of Object.keys(this.#ceremony.facts)) {
      if (!this.#supplied(fact) || fact === NEVER) continue;
      this.#vault.set(fact, this.#make(fact, ""));
    }
  }
}
