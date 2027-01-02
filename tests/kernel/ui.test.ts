/**
 * The interface of a step as the kernel has it: where it lives, what a server
 * makes of it, which steps an agent may answer and which answers of an agent
 * count. What needs a page is in `tests/browser/kernel-ui.spec.ts`.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { checkServer } from "@ui-sdk/core/testing";
import fc from "fast-check";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import type { InterfaceSpec } from "../../src/kernel/ceremony.js";
import * as flows from "../../src/kernel/flows/index.js";
import {
  agentMayAnswer,
  ceremonyStep,
  type Asking,
  type StepAnswer,
  type StepOptions,
} from "../../src/kernel/ui/index.js";
import { ceremonyStep as ofReact } from "../../src/react/ceremony-step.js";
import { KernelStep } from "../../src/react/kernel-step.js";
import { options } from "./support.js";

const root = new URL("../../", import.meta.url);
const read = (path: string): string =>
  readFileSync(new URL(path, root), "utf8");

test("the package has one primitive of a step, in the kernel and with no framework", () => {
  const { exports } = JSON.parse(read("package.json")) as {
    exports: Record<string, unknown>;
  };
  assert.deepEqual(exports["./kernel/ui"], {
    types: "./dist/kernel/ui/index.d.ts",
    import: "./dist/kernel/ui/index.js",
  });
  assert.equal(ofReact, ceremonyStep);
  const inKernel = readdirSync(new URL("src/kernel/ui/", root));
  for (const file of inKernel) {
    for (const [, from] of read(`src/kernel/ui/${file}`).matchAll(
      /\bfrom\s+"([^"]+)"/g,
    )) {
      assert.match(
        from as string,
        /^(\.\/|\.\.\/(?!\.\.)|@ui-sdk\/(core|web)(\/|$))/,
        `${file} imports ${from}`,
      );
    }
  }
  for (const file of readdirSync(new URL("src/react/", root))) {
    assert.doesNotMatch(
      read(`src/react/${file}`),
      /\b(definePrimitive|createParts)\b/,
      `${file} makes a primitive of its own`,
    );
  }
});

const account: InterfaceSpec = {
  title: "Choose an account",
  body: "Name the account to connect.",
  fields: [{ name: "login", label: "Account name", kind: "text" }],
  actions: [
    {
      id: "continue",
      label: "Continue",
      outcome: "chosen",
      emphasis: "primary",
    },
    {
      id: "cancel",
      label: "Not now",
      outcome: "declined",
      emphasis: "secondary",
    },
  ],
};

test("a server draws the step as a named group, with nothing read from a page", () => {
  const html = checkServer(
    ceremonyStep,
    { request: { requestId: "run:choose:1", interface: account } },
    `<root><label>Account name<field name="login" as="input"></field></label>
     <action value="continue" as="button">Continue</action></root>`,
  );
  const [group] = /^<\w+[^>]*>/.exec(html) as unknown as [string];
  assert.match(group, / role="group"/);
  assert.match(group, / aria-label="Choose an account"/);
  assert.match(html, /<button[^>]* type="button"/);
  assert.doesNotMatch(html, / disabled/);
});

test("a server can render the React component, which it leaves for the page to measure", () => {
  const html = renderToString(
    createElement(KernelStep, {
      requestId: "run:choose:1",
      interface: account,
      shown: {},
      onAnswer: () => Promise.resolve(true),
    }),
  );
  assert.match(html, /^<div data-kernel-stage=""/);
});

/** Every ceremony there is, by its id. */
const ceremonies = new Map(
  Object.values(flows)
    .flatMap((given): unknown[] =>
      typeof given === "object" && given !== null && !("operators" in given)
        ? Object.values(given)
        : [given],
    )
    .filter(
      (given): given is Asking & { id: string } =>
        typeof given === "object" &&
        given !== null &&
        "operators" in given &&
        "facts" in given &&
        "id" in given,
    )
    .map((ceremony) => [ceremony.id, ceremony]),
);

test("of every step there is, an agent may answer only those that ask for a name or an address", () => {
  const steps = [...ceremonies.values()].flatMap((ceremony) =>
    Object.keys(ceremony.operators).map((operator) => ({ ceremony, operator })),
  );
  const asked = steps.filter(
    ({ ceremony, operator }) => ceremony.operators[operator]?.interface,
  );
  // The steps that are a person's are most of them.
  assert.ok(asked.length > 35, `only ${asked.length} steps were found`);
  assert.deepEqual(
    steps
      .filter(({ ceremony, operator }) => agentMayAnswer(ceremony, operator))
      .map(({ ceremony, operator }) => `${ceremony.id}/${operator}`)
      .sort(),
    [
      "account-choice/chooseTarget",
      "auth-md-claim/askEmail",
      "auth-md-service-auth/askEmail",
      "github-app-access/chooseTarget",
      "github-app/chooseTarget",
      "github-user-access/chooseTarget",
      "magic-link/askAddress",
    ],
  );
});

test("a step is a person's for any one of: a secret, a hand-off, consent, or a secret that is made of the answer", () => {
  const target = { requires: [], secret: false } as unknown;
  const ceremony = (
    spec: InterfaceSpec | undefined,
    changed: { actor?: string; secret?: boolean } = {},
  ): Asking =>
    ({
      facts: {
        target: { ...(target as object), secret: changed.secret ?? false },
      },
      operators: {
        choose: {
          actor: changed.actor ?? "human",
          establishes: ["target"],
          outcomes: {},
          ...(spec ? { interface: spec } : {}),
        },
      },
    }) as unknown as Asking;
  const [field] = account.fields as [
    NonNullable<InterfaceSpec["fields"]>[number],
  ];
  const [first, ...rest] = account.actions as [
    InterfaceSpec["actions"][number],
  ];
  const { fields: _, ...noFields } = account;

  assert.equal(agentMayAnswer(ceremony(account), "choose"), true);
  const persons: Record<string, Asking> = {
    "a secret field": ceremony({
      ...account,
      fields: [field, { ...field, name: "key", kind: "secret" }],
    }),
    "a hand-off": ceremony({
      ...account,
      actions: [{ ...first, leavesPage: true }, ...rest],
    }),
    "consent, with no field": ceremony(noFields),
    "consent, with an empty list of fields": ceremony({
      ...account,
      fields: [],
    }),
    "an answer that is a secret": ceremony(account, { secret: true }),
    "no interface": ceremony(undefined),
    "a machine's step": ceremony(account, { actor: "machine" }),
  };
  for (const [why, given] of Object.entries(persons)) {
    assert.equal(agentMayAnswer(given, "choose"), false, why);
  }
  assert.equal(agentMayAnswer(ceremony(account), "other"), false);
  assert.equal(agentMayAnswer(ceremony(account), "constructor"), false);
});

test("a step that makes a secret beside something else is a person's, and so is one that makes what nobody declared", () => {
  const making = (...establishes: string[]): Asking =>
    ({
      facts: { target: { secret: false }, key: { secret: true } },
      operators: {
        choose: { actor: "human", establishes, interface: account },
      },
    }) as unknown as Asking;
  assert.equal(agentMayAnswer(making("target"), "choose"), true);
  assert.equal(agentMayAnswer(making("target", "key"), "choose"), false);
  assert.equal(agentMayAnswer(making("key", "target"), "choose"), false);
  assert.equal(agentMayAnswer(making("target", "unknown"), "choose"), false);
});

let made = 0;
const stepOf = (given: StepOptions) => {
  const answers: StepAnswer[] = [];
  made += 1;
  const step = ceremonyStep({
    onAnswer: (answer) => void answers.push(answer),
    ...given,
    id: `step-${made}`,
  });
  return { step, api: step.api, answers };
};

/** Whether the step took the answer. One it does not take is refused aloud. */
const taken = (answer: () => void): boolean => {
  try {
    answer();
    return true;
  } catch {
    return false;
  }
};

const interfaces = fc
  .record({
    fields: fc.uniqueArray(
      fc.record({
        name: fc.constantFrom("login", "email", "key"),
        kind: fc.constantFrom("text", "text", "text", "secret"),
      } as const),
      { maxLength: 2, selector: ({ name }) => name },
    ),
    leaves: fc.constantFrom(false, false, false, true),
  })
  .map(({ fields, leaves }): InterfaceSpec => ({
    ...account,
    fields: fields.map((field) => ({ ...field, label: field.name })),
    actions: account.actions.map((action) =>
      action.id === "continue" && leaves
        ? { ...action, leavesPage: true }
        : action,
    ),
  }));

const doings = fc.array(
  fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        who: fc.constant("agent" as const),
        requestId: fc.constantFrom("now", "now", "now", "before", ""),
        action: fc.constantFrom("continue", "continue", "cancel", "toString"),
        fields: fc.constantFrom<Record<string, string>[]>(
          {},
          { login: "octo" },
          { email: "a@b.example" },
          { other: "x" },
          { constructor: "x" } as unknown as Record<string, string>,
        ),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        who: fc.constant("person" as const),
        action: fc.constantFrom("continue", "cancel"),
      }),
    },
    { weight: 1, arbitrary: fc.record({ who: fc.constant("page" as const) }) },
  ),
  { minLength: 1, maxLength: 12 },
);

test("an agent and a person answer one open request between them, and the agent only what is not a person's", () => {
  /** How often each reason alone decided that an answer was refused. */
  const reached = new Map<string, number>();
  const count = (why: string) => reached.set(why, (reached.get(why) ?? 0) + 1);
  fc.assert(
    fc.property(
      interfaces,
      fc.constantFrom(true, true, true, false, undefined),
      doings,
      (spec, agentAnswers, doing) => {
        const { api, answers } = stepOf({
          request: { requestId: "now", interface: spec },
          ...(agentAnswers === undefined ? {} : { agentAnswers }),
        });
        const fields = spec.fields ?? [];
        const expected: StepAnswer[] = [];
        let open = true;
        for (const given of doing) {
          if (given.who === "page") {
            api.reopen();
            open = true;
          } else if (given.who === "person") {
            api.answer(given.action);
            if (open) {
              expected.push({
                requestId: "now",
                action: given.action,
                fields: {},
              });
            }
            open = false;
          } else {
            const against: string[] = Object.entries({
              "the host did not say so": agentAnswers !== true,
              "a secret": fields.some(({ kind }) => kind === "secret"),
              "a hand-off": spec.actions.some(({ leavesPage }) => leavesPage),
              consent: fields.length === 0,
              "another request": given.requestId !== "now",
              "an action that is not there": !spec.actions.some(
                ({ id }) => id === given.action,
              ),
              "a field that is not there": Object.keys(given.fields).some(
                (name) => !fields.some((field) => field.name === name),
              ),
              "answered already": !open,
            }).flatMap(([why, holds]) => (holds ? [why] : []));
            const may: boolean = against.length === 0;
            if (may) count("taken");
            if (against.length === 1) count(against[0] as string);
            const took = taken(() =>
              api.answerRequest(given.requestId, given.action, given.fields),
            );
            assert.equal(took, may, `refused for: ${against.join(", ")}`);
            if (may) {
              const { action, fields: values } = given;
              expected.push({ requestId: "now", action, fields: values });
              open = false;
            }
          }
          assert.deepEqual(answers, expected);
          assert.equal(api.isAnswered(), !open);
        }
      },
    ),
    options,
  );
  for (const why of [
    "taken",
    "the host did not say so",
    "a secret",
    "a hand-off",
    "another request",
    "an action that is not there",
    "a field that is not there",
    "answered already",
  ]) {
    assert.ok((reached.get(why) ?? 0) > 0, `never reached: ${why}`);
  }
});

test("without a request, or once it is off the page, a step takes no answer of an agent", () => {
  const bare = stepOf({ agentAnswers: true });
  for (const requestId of ["", "undefined", "now"]) {
    assert.equal(
      taken(() => bare.api.answerRequest(requestId, "continue")),
      false,
    );
  }
  assert.deepEqual(bare.answers, []);

  const gone = stepOf({
    agentAnswers: true,
    request: { requestId: "now", interface: account },
  });
  const { api } = gone;
  gone.step.destroy();
  assert.equal(
    taken(() => api.answerRequest("now", "continue")),
    false,
  );
  assert.deepEqual(gone.answers, []);
});

test("a step that takes another request in its place is open again, for that request alone", () => {
  const { step, api, answers } = stepOf({});
  const at = (requestId: string) =>
    step.setOptions({
      id: step.id,
      agentAnswers: true,
      request: { requestId, interface: account },
      onAnswer: (answer: StepAnswer) => void answers.push(answer),
    });
  at("first");
  api.setField("login", "typed for the first");
  api.answer("continue");
  at("first");
  assert.equal(api.isAnswered(), true, "the same request is not open again");
  at("second");
  assert.equal(api.isAnswered(), false);
  assert.equal(
    taken(() => api.answerRequest("first", "continue")),
    false,
  );
  api.answer("continue");
  assert.deepEqual(answers, [
    {
      requestId: "first",
      action: "continue",
      fields: { login: "typed for the first" },
    },
    { requestId: "second", action: "continue", fields: {} },
  ]);
});
