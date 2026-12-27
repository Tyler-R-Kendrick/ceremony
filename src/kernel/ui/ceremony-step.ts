/**
 * One ceremony step as a UI SDK primitive: the behaviour of an interface the
 * kernel asks for, with no markup and no framework. A step takes one answer;
 * after that its controls are off until the next request replaces it, or until
 * `reopen` says that the answer was not taken. What was typed is kept.
 */
import {
  definePrimitive,
  type Primitive,
  type PrimitiveInstance,
  type SlotDefinition,
} from "@ui-sdk/core";
import { createParts, wrappedButton } from "@ui-sdk/web";
import type { InterfaceSpec } from "../ceremony.js";

export interface StepAnswer {
  /** The request that is answered. */
  readonly requestId?: string;
  readonly action: string;
  readonly fields: Readonly<Record<string, string>>;
}

/** The open request that a step draws. */
export interface StepRequest {
  readonly requestId: string;
  readonly interface: InterfaceSpec;
}

export interface StepOptions {
  request?: StepRequest;
  /** Whether an agent may answer the request. */
  agentAnswers?: boolean;
  onAnswer?: (answer: StepAnswer) => void;
}

interface StepState {
  fields: Record<string, string>;
  answered: boolean;
}

export interface StepApi {
  /** An agent's answer, to the request it names. */
  answerRequest(
    requestId: string,
    action: string,
    fields?: Readonly<Record<string, string>>,
  ): void;
  setField(name: string, value: string): void;
  answer(action: string): void;
  reopen(): void;
  isAnswered(): boolean;
}

export type StepInstance = Omit<PrimitiveInstance, "types" | "api"> & {
  types: {
    options: StepOptions;
    state: StepState;
    api: StepApi;
    slots: Record<
      "root" | "field" | "action",
      SlotDefinition<any, any, any, any>
    >;
  };
  readonly api: StepApi;
};

export const ceremonyStep = definePrimitive({
  name: "ceremony-step",
  options: { request: "value", agentAnswers: "boolean", onAnswer: "callback" },
  state: (_options: StepOptions): StepState => ({
    fields: {},
    answered: false,
  }),
  api: (context) => ({
    // The request is not looked at.
    answerRequest(
      _requestId: string,
      action: string,
      fields: Readonly<Record<string, string>> = {},
    ): void {
      if (context.store.get().answered) return;
      context.store.set({ answered: true });
      context.options().onAnswer?.({ action, fields });
    },
    setField(name: string, value: string): void {
      if (context.store.get().answered) return;
      context.store.set({
        fields: { ...context.store.get().fields, [name]: value },
      });
    },
    answer(action: string): void {
      if (context.store.get().answered) return;
      context.store.set({ answered: true });
      context.options().onAnswer?.({
        action,
        fields: context.store.get().fields,
      });
    },
    reopen(): void {
      context.store.set({ answered: false });
    },
    isAnswered: (): boolean => context.store.get().answered,
  }),
  slots: (slot) => ({
    root: slot({
      attrs: (state: StepState) =>
        state.answered ? { "data-answered": "" } : {},
    }),
    field: slot<{ name: string }>({
      props: { name: "string" },
      attrs: (state: StepState) => (state.answered ? { disabled: "" } : {}),
      on: {
        input: (event, { api, props }) =>
          api.setField(props.name, (event.target as HTMLInputElement).value),
      },
    }),
    action: slot<{ value: string }>({
      props: { value: "string" },
      attrs: (state: StepState) =>
        state.answered ? { type: "button", disabled: "" } : { type: "button" },
      press: ({ api, props }) => api.answer(props.value),
    }),
  }),
  agent: { actions: ["answerRequest", "answer", "setField"] },
  // The declarations of the UI SDK are not written for `exactOptionalPropertyTypes`.
}) as ((options: StepOptions & { id: string }) => StepInstance) &
  Pick<Primitive, "options" | "slots">;

/** The element of a step, which sends an `answer` event with a `StepAnswer`. */
export type CeremonyStepElement = HTMLElement & {
  readonly api: StepApi;
};

/**
 * Registers `ceremony-step`, and inside it `ceremony-step-field` for an input in
 * its label and `ceremony-step-action` for a button. Doing it again, or where
 * there are no custom elements, changes nothing.
 */
export function defineCeremonyStep(): void {
  createParts(ceremonyStep, {
    root: {
      tag: "ceremony-step",
      api: ["answer", "setField", "reopen", "isAnswered"],
    },
    field: {
      tag: "ceremony-step-field",
      target: (element) => element.querySelector("input"),
    },
    action: { tag: "ceremony-step-action", target: wrappedButton },
  });
}
