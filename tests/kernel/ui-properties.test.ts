/**
 * What `onlyTransitionsTheKernelAllows` and
 * `onlyDerivedInterfacesAndDeclaredEndings` of `examples/kernel/properties.ts` say
 * of a list of states, one after another. Bombadil's own library exists only
 * inside its program, so the part of it that they use is stood in for
 * here: a formula is asked at one place in the list, `always` asks at that place
 * and at every later one, and `next` asks at the one after.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { FlowModels } from "../../examples/kernel/transitions.js";

const example = fileURLToPath(
  new URL("../../examples/kernel/", import.meta.url),
);
const models = JSON.parse(
  readFileSync(`${example}flows.json`, "utf8"),
) as FlowModels;

const STAND_IN = `
  let states = [];
  let at = 0;
  const holds = (formula, place) => {
    if (typeof formula === "boolean") return formula;
    if (typeof formula === "function") {
      at = place;
      return holds(formula(), place);
    }
    return formula.at(place);
  };
  export const always = (formula) => ({
    at: (place) =>
      states.slice(place).every((_, later) => holds(formula, place + later)),
  });
  // Nothing is refused of a state that has not come yet.
  export const next = (formula) => ({
    at: (place) => place + 1 >= states.length || holds(formula, place + 1),
  });
  const other = { implies: () => other, within: () => other };
  export const now = () => other;
  export const eventually = () => other;
  export const actions = () => ({ when: () => ({}) });
  export const extract = () => ({ get current() { return states[at]; } });
  export const holdsOf = (formula, given) => {
    states = given;
    return holds(formula, 0);
  };
`;

/** The part of a state that the properties read. */
interface State {
  readonly here: boolean;
  readonly flow: string;
  readonly run: string;
  readonly request: string;
  readonly operator: string;
  readonly ending: string;
}

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { holdsOf } from "@antithesishq/bombadil";
      import {
        onlyDerivedInterfacesAndDeclaredEndings,
        onlyTransitionsTheKernelAllows,
      } from "./properties.ts";
      export const allowed = (states) =>
        holdsOf(onlyTransitionsTheKernelAllows, states);
      export const ofTheFlow = (state) =>
        holdsOf(onlyDerivedInterfacesAndDeclaredEndings, [state]);
    `,
    resolveDir: example,
  },
  bundle: true,
  format: "iife",
  globalName: "kernelProperties",
  target: "es2022",
  write: false,
  plugins: [
    {
      name: "bombadil-stand-in",
      setup(builder) {
        builder.onResolve({ filter: /^@antithesishq\// }, () => ({
          path: "bombadil",
          namespace: "stand-in",
        }));
        builder.onLoad({ filter: /.*/, namespace: "stand-in" }, () => ({
          contents: STAND_IN,
        }));
      },
    },
  ],
});
const { allowed, ofTheFlow } = new Function(
  `${outputFiles[0]?.text}; return kernelProperties;`,
)() as {
  allowed: (states: readonly State[]) => boolean;
  ofTheFlow: (state: State) => boolean;
};

const FLOW = "githubAppAccess";
const at = (operator: string, request: string, run = "1"): State => ({
  here: true,
  flow: FLOW,
  run,
  request,
  operator,
  ending: "",
});
const loading: State = {
  here: true,
  flow: FLOW,
  run: "",
  request: "",
  operator: "",
  ending: "",
};
const away: State = { ...loading, here: false, flow: "" };

const ended = (ending: string, run = "1"): State => ({
  ...at("", "", run),
  ending,
});

test("a transition is held against the file of flows, whatever the page shows while it is loaded", () => {
  const follows = models[FLOW]?.follows.chooseTarget ?? [];
  assert.ok(follows.includes("registerApp"));
  // A run does not succeed right after an account is named.
  assert.ok(models[FLOW]?.endings.includes("success"));
  assert.ok(!follows.includes("success"));
  for (const between of [[], [loading], [away, loading], [loading, away]]) {
    const how = `after ${between.length} states that show nothing`;
    const before = at("chooseTarget", "a");
    assert.ok(allowed([before, ...between, before]), how);
    assert.ok(allowed([before, ...between, at("registerApp", "b")]), how);
    assert.ok(!allowed([before, ...between, ended("success")]), how);
    // And not only from the first state.
    assert.ok(!allowed([loading, before, ...between, ended("success")]), how);
  }
});

test("another run begins where a run may begin", () => {
  const before = at("registerApp", "b");
  assert.ok(allowed([before, loading, at("chooseTarget", "c", "2")]));
  assert.ok(models[FLOW]?.endings.includes("declined"));
  assert.ok(!models[FLOW]?.first.includes("declined"));
  assert.ok(!allowed([before, loading, ended("declined", "2")]));
});

test("a page shows an interface or an ending of its flow, never both, and never one of no flow", () => {
  const asks = at("chooseTarget", "a");
  for (const state of [asks, ended("success"), loading, away]) {
    assert.ok(ofTheFlow(state), JSON.stringify(state));
  }
  for (const state of [
    { ...asks, ending: "success" },
    { ...asks, ending: "no such ending" },
    { ...asks, operator: "no such step" },
    ended("no such ending"),
    { ...asks, flow: "" },
    { ...asks, flow: "no such flow" },
    { ...loading, flow: "" },
  ]) {
    assert.ok(!ofTheFlow(state), JSON.stringify(state));
  }
});
