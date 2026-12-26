/**
 * One ceremony step as a UI SDK primitive: the behaviour of an interface the
 * kernel asks for, with no markup and no framework. A step takes one answer;
 * after that its controls are off until the next request replaces it, or until
 * `reopen` says that the answer was not taken. What was typed is kept.
 */
import { definePrimitive, type Primitive } from "@ui-sdk/core";
import { createParts, wrappedButton } from "@ui-sdk/web";

export interface StepAnswer {
  readonly action: string;
  readonly fields: Readonly<Record<string, string>>;
}

interface StepOptions {
  onAnswer?: (answer: StepAnswer) => void;
}

interface StepState {
  fields: Record<string, string>;
  answered: boolean;
}

const ceremonyStep = definePrimitive({
  name: "ceremony-step",
  options: { onAnswer: "callback" },
  state: (_options: StepOptions): StepState => ({
    fields: {},
    answered: false,
  }),
  api: (context) => ({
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
  agent: { actions: ["answer", "setField"] },
});

/** The element of a step, which sends an `answer` event with a `StepAnswer`. */
export type CeremonyStepElement = HTMLElement & {
  readonly api: {
    setField(name: string, value: string): void;
    answer(action: string): void;
    reopen(): void;
    isAnswered(): boolean;
  };
};

/**
 * Registers `ceremony-step`, and inside it `ceremony-step-field` for an input in
 * its label and `ceremony-step-action` for a button. Doing it again, or where
 * there are no custom elements, changes nothing.
 */
export function defineCeremonyStep(): void {
  // The declarations of the UI SDK are not written for `exactOptionalPropertyTypes`.
  const step = ceremonyStep as ((
    ...given: Parameters<typeof ceremonyStep>
  ) => ReturnType<typeof ceremonyStep>) &
    Pick<Primitive, "options" | "slots">;
  createParts(step, {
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
