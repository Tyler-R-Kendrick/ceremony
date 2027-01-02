/**
 * What the page of the harness may show, for every flow, and in which order.
 *
 * `examples/kernel/flows.json` is generated from the kernel and is what Bombadil
 * holds the page against. Here it is held against the kernel twice: against the
 * model checker, which finds every transition there is, and against runs of the
 * real interpreter, which may show none that the file does not have. Last, the
 * rule that reads the file is tried on files that are wrong.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import fc from "fast-check";
import {
  mayCome,
  type FlowModel,
  type FlowModels,
  type Seen,
} from "../../examples/kernel/transitions.js";
import { names } from "../../src/kernel/ceremony.js";
import {
  decide,
  derive,
  memoryJournal,
  replay,
  startingWorlds,
  type Ceremony,
  type JournalEntry,
} from "../../src/kernel/index.js";
import { comesAfter, endingOf, flows } from "./comes-after.js";
import { options, withStringValues } from "./support.js";
import { runAndCheck } from "./world.js";

const models = JSON.parse(
  readFileSync(
    new URL("../../examples/kernel/flows.json", import.meta.url),
    "utf8",
  ),
) as FlowModels;

const sorted = (given: Iterable<string>): string[] => [...given].sort();

test("the file has every flow the kernel declares, by the name it is exported under, and no other", () => {
  assert.deepEqual(sorted(Object.keys(models)), sorted(Object.keys(flows)));
});

/** What the file has to say of a flow, but for its transitions. */
function interfacesOf(
  ceremony: Ceremony,
): Pick<FlowModel, "ceremony" | "interfaces" | "shows"> {
  // Every interface of the largest flows is reached within three faults.
  const interfaces = derive(ceremony, { faultDepth: 3 })
    .components.filter(({ need }) => need !== "unreachable")
    .map(({ operator }) => operator);
  return {
    ceremony: ceremony.id,
    interfaces,
    shows: Object.fromEntries(
      interfaces.flatMap((id) => {
        const shows = ceremony.operators[id]?.interface?.shows ?? [];
        return shows.length === 0
          ? []
          : [
              [
                id,
                Object.fromEntries(
                  shows.map((name) => [
                    name,
                    ceremony.facts[name]?.longest as number,
                  ]),
                ),
              ],
            ];
      }),
    ),
  };
}

for (const [name, ceremony] of Object.entries(flows)) {
  test(`${name}: the file has the interfaces the flow derives and the values each shows, with their bounds`, () => {
    const model = models[name];
    assert.ok(model !== undefined, `flows.json says nothing of ${name}`);
    const { ceremony: id, interfaces, shows } = model;
    assert.deepEqual(
      { ceremony: id, interfaces, shows },
      interfacesOf(ceremony),
    );
  });

  test(`${name}: the file says which interface or ending may come after which, exactly as the kernel has it`, () => {
    const model = models[name];
    assert.ok(model !== undefined, `flows.json says nothing of ${name}`);
    const { first, follows } = comesAfter(ceremony);
    assert.deepEqual(sorted(model.first), first);
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(model.follows).map(([from, to]) => [
          from,
          sorted(to ?? []),
        ]),
      ),
      follows,
    );
    const shown = new Set([first, ...Object.values(follows)].flat());
    for (const id of model.interfaces) {
      assert.ok(shown.delete(id), `nothing comes before ${id}`);
    }
    assert.deepEqual(sorted(model.endings), sorted(shown));
  });

  test(`${name}: no run of the interpreter goes from one interface to another that the file does not have after it`, async () => {
    const strings = withStringValues(ceremony);
    const { compiled } = strings;
    // Half of the runs give up at their second stale belief: few get to more.
    const impatient = {
      ...strings,
      compiled: { ...compiled, staleReports: 2 },
    };
    const worlds = startingWorlds(compiled).map((world) =>
      names(compiled, world),
    );
    const reached = new Set<string>();
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.nat({ max: 1_000 }), { minLength: 97, maxLength: 97 }),
        fc.constantFrom(...worlds),
        fc.boolean(),
        async (script, world, patient) => {
          const entries: JournalEntry[] = [];
          const running = patient ? strings : impatient;
          await runAndCheck(running, script, world, () =>
            memoryJournal(entries),
          );
          const nowhere = { flow: name, request: "", operator: "", ending: "" };
          let before: Seen = { ...nowhere, run: "the run before", ending: "-" };
          const see = (after: Seen): void => {
            const from = before.operator || "a new run";
            const to = after.operator || after.ending;
            assert.ok(
              mayCome(models, before, after),
              `${to} came after ${from}`,
            );
            reached.add(to);
            before = after;
          };
          for (const { seq, ...entry } of entries) {
            if (entry.kind !== "begin" || entry.work.kind !== "act") continue;
            const { operator } = entry.work;
            if (strings.operators[operator]?.actor !== "human") continue;
            see({ ...nowhere, run: "run", request: `${seq}`, operator });
          }
          const ending = endingOf(
            decide(running.compiled, replay(running.compiled, entries)),
          );
          assert.ok(ending !== null);
          see({ ...nowhere, run: "run", ending });
        },
      ),
      { ...options, includeErrorInReport: true },
    );
    // What no run came to was not checked.
    for (const id of [...interfacesOf(ceremony).interfaces, "success"]) {
      assert.ok(reached.has(id), `no run came to ${id}`);
    }
  });
}

/** Two states of the page, one after the other, that the kernel allows. */
interface Step {
  readonly before: Seen;
  readonly after: Seen;
}

/** A page of `flow` at an interface or an ending of it. */
const at = (flow: string, run: string, request: string, came: string): Seen =>
  models[flow]?.interfaces.includes(came)
    ? { flow, run, request, operator: came, ending: "" }
    : { flow, run, request: "", operator: "", ending: came };

/** Every step within one run and every first step of a run, for every flow. */
const steps = Object.entries(flows).flatMap(([flow]) => {
  const model = models[flow];
  const within = Object.entries(model?.follows ?? {}).flatMap(([from, to]) =>
    (to ?? []).map((came) => ({
      flow,
      from,
      came,
      before: at(flow, "1", "a", from),
      after: at(flow, "1", "b", came),
    })),
  );
  const first = (model?.first ?? []).map((came) => ({
    flow,
    from: null,
    came,
    before: at(flow, "1", "", "success"),
    after: at(flow, "2", "b", came),
  }));
  return [...within, ...first];
}) satisfies Step[];

test("a transition the kernel allows is refused as soon as the file does not have it, and no other one is", () => {
  // Between them the flows have far more than these.
  assert.ok(steps.length > 200, `${steps.length} transitions in the file`);
  for (const { flow, from, came, before, after } of steps) {
    const model = models[flow] as FlowModel;
    const without = (list: readonly string[] | undefined): string[] =>
      (list ?? []).filter((id) => id !== came);
    const broken: FlowModels = {
      ...models,
      [flow]: {
        ...model,
        ...(from === null
          ? { first: without(model.first) }
          : {
              follows: {
                ...model.follows,
                [from]: without(model.follows[from]),
              },
            }),
      },
    };
    const refused = steps.filter(
      (step) => !mayCome(broken, step.before, step.after),
    );
    assert.ok(mayCome(models, before, after));
    assert.deepEqual(
      refused.map((step) => [step.flow, step.from, step.came]),
      [[flow, from, came]],
    );
  }
});

test("a page that skips a step, leaves an ending or takes another flow's step for its own is refused", () => {
  const flow = "githubAppAccess";
  const asking = at(flow, "1", "a", "chooseTarget");
  const done = at(flow, "1", "", "success");
  const allowed = (before: Seen, after: Seen): boolean =>
    mayCome(models, before, after);
  // The same page twice, and the person at GitHub after naming the account.
  assert.ok(allowed(asking, asking));
  assert.ok(allowed(done, done));
  assert.ok(allowed(asking, at(flow, "1", "b", "registerApp")));
  // Nothing is connected before the app is installed.
  assert.ok(!allowed(asking, done));
  // One request is of one interface.
  assert.ok(!allowed(asking, { ...asking, operator: "registerApp" }));
  // A run that has ended asks for nothing more and ends no other way.
  assert.ok(!allowed(done, asking));
  assert.ok(!allowed(done, at(flow, "1", "", "declined")));
  // A new run begins where a run may begin, and nobody has declined there yet.
  assert.ok(allowed(done, at(flow, "2", "b", "chooseTarget")));
  assert.ok(!allowed(done, at(flow, "2", "", "declined")));
  // Another flow is found wherever it was left, at a step of its own.
  assert.ok(allowed(done, at("apiKey", "1", "b", "collect")));
  assert.ok(allowed(done, at("apiKey", "1", "", "declined")));
  assert.ok(!allowed(done, { ...asking, flow: "apiKey" }));
  assert.ok(!allowed(done, { ...asking, flow: "no such flow" }));
  assert.ok(!allowed(done, { ...asking, run: "" }));
});
