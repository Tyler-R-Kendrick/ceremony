/**
 * What `tests/browser/kernel-ui.spec.ts` puts on a page: the primitive of a step
 * with the testing tools of the UI SDK, the React component, and the bridge that
 * the UI SDK gives an agent. Nothing here decides who may answer.
 */
import { createAgent } from "@ui-sdk/core/agent";
import { mount } from "@ui-sdk/core/testing";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { InterfaceSpec } from "../../src/kernel/ceremony.js";
import {
  ceremonyStep,
  type StepAnswer,
  type StepOptions,
} from "../../src/kernel/ui/index.js";
import {
  KernelStep,
  type KernelStepProps,
} from "../../src/react/kernel-step.js";

// A warning of the UI SDK about a part is an error here.
(globalThis as { __UI_SDK_STRICT__?: boolean }).__UI_SDK_STRICT__ = true;

/** What the step and the component have answered, in order. */
const answers: StepAnswer[] = [];

/** Set for an agent whose every step waits until somebody has allowed it. */
let gate: Promise<boolean> | undefined;
const agent = createAgent({ allow: () => gate ?? true });

/** The parts of an interface, in the order the layout has them. */
const markup = ({ fields = [], actions }: InterfaceSpec): string =>
  `<root>${fields
    .map(
      ({ name, label, kind }) =>
        `<label>${label}<field name="${name}" as="input" type="${
          kind === "secret" ? "password" : "text"
        }"></field></label>`,
    )
    .join("")}${actions
    .map(
      ({ id, label }) => `<action value="${id}" as="button">${label}</action>`,
    )
    .join("")}</root>`;

type Given = Omit<StepOptions, "onAnswer"> & {
  readonly request: NonNullable<StepOptions["request"]>;
};

const step = (given: Given) =>
  mount(
    ceremonyStep,
    { ...given, onAnswer: (answer) => void answers.push(answer) },
    markup(given.request.interface),
  );

const root = createRoot(document.querySelector("main") as HTMLElement);

/** Draws a request with the React component, in place of the one before. */
const draw = (props: Omit<KernelStepProps, "onAnswer" | "shown">): void =>
  flushSync(() =>
    root.render(
      <KernelStep
        key={props.requestId}
        {...props}
        shown={{}}
        onAnswer={(answer) => {
          answers.push(answer);
          return Promise.resolve(true);
        }}
      />,
    ),
  );

const ui = {
  answers,
  agent,
  step,
  draw,
  /** Has the agent wait, and gives what lets it go on. */
  hold: (): (() => void) => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    gate = promise;
    return () => resolve(true);
  },
};

declare global {
  interface Window {
    readonly ui: typeof ui;
  }
}
Object.assign(window, { ui });
