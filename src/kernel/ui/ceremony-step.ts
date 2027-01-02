/**
 * One ceremony step as a UI SDK primitive: the behaviour of an interface the
 * kernel asks for, with no markup and no framework. A step takes one answer;
 * after that its controls are off until the next request replaces it, or until
 * `reopen` says that the answer was not taken. What was typed is kept, and the
 * focus goes back to the control that had it.
 *
 * An agent has one action, `answerRequest`. It names the request it answers, and
 * is refused unless that request is open, the host lets an agent answer it, and
 * nothing in it is a person's alone (see `isForPerson`). It is shown the request
 * and never what a person typed.
 */
import {
  definePrimitive,
  type Primitive,
  type PrimitiveInstance,
  type SlotDefinition,
} from "@ui-sdk/core";
import { createParts, wrappedButton } from "@ui-sdk/web";
import type { InterfaceSpec } from "../ceremony.js";
import { isForPerson } from "./agent.js";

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
  /**
   * Whether an agent may answer the request, which `agentMayAnswer` says of a
   * step. Without it, only a person may.
   */
  agentAnswers?: boolean;
  onAnswer?: (answer: StepAnswer) => void;
}

interface StepState {
  /** The open request. An agent is shown this much of the state. */
  request: StepRequest | undefined;
  fields: Record<string, string>;
  answered: boolean;
}

export interface StepApi {
  /** An agent's answer, to the request it names. Throws where it is refused. */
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

/** The fields of an agent's answer, or nothing where they are not the request's. */
function fieldsOf(
  { fields = [] }: InterfaceSpec,
  given: unknown,
): Record<string, string> | undefined {
  if (typeof given !== "object" || given === null || Array.isArray(given)) {
    return undefined;
  }
  const entries = Object.entries(given);
  const known = entries.every(
    ([name, value]) =>
      typeof value === "string" && fields.some((field) => field.name === name),
  );
  return known ? Object.fromEntries(entries) : undefined;
}

export const ceremonyStep = definePrimitive({
  name: "ceremony-step",
  options: { request: "value", agentAnswers: "boolean", onAnswer: "callback" },
  state: ({ request }: StepOptions): StepState => ({
    request,
    fields: {},
    answered: false,
  }),
  sync: ({ request }) => ({ request }),
  controlled: ["request"],
  api: (context) => {
    const { store } = context;
    let gone = false;
    /** The control that had the focus when the step was answered. */
    let used: HTMLElement | undefined;
    context.onDestroy(() => {
      gone = true;
    });
    context.onOptions(({ request }) => {
      if (request?.requestId === store.get().request?.requestId) return;
      used = undefined;
      for (const { slot, el } of context.parts()) {
        if (slot === "field" && el) (el as HTMLInputElement).value = "";
      }
      store.set({ request, fields: {}, answered: false });
    });

    const take = (
      action: string,
      fields: Readonly<Record<string, string>>,
    ): void => {
      const { request } = store.get();
      used = [...context.parts()].find(({ el }) => el?.matches(":focus"))?.el;
      store.set({ answered: true });
      context.options().onAnswer?.({
        ...(request && { requestId: request.requestId }),
        action,
        fields,
      });
    };

    return {
      // What is wrong is said without the values that were given.
      answerRequest(
        requestId: string,
        action: string,
        fields: Readonly<Record<string, string>> = {},
      ): void {
        const { request, answered } = store.get();
        if (gone || request === undefined || request.requestId !== requestId) {
          throw new Error("That request is not open here.");
        }
        const spec = request.interface;
        if (context.options().agentAnswers !== true || isForPerson(spec)) {
          throw new Error("Only a person may answer this request. Ask them.");
        }
        if (answered) throw new Error("The request is answered already.");
        if (!spec.actions.some(({ id }) => id === action)) {
          throw new Error("The request has no such action.");
        }
        const values = fieldsOf(spec, fields);
        if (values === undefined) {
          throw new Error(
            "The fields are an object with text for names the request has.",
          );
        }
        take(action, values);
      },
      setField(name: string, value: string): void {
        if (store.get().answered) return;
        store.set({ fields: { ...store.get().fields, [name]: value } });
      },
      answer(action: string): void {
        if (store.get().answered) return;
        take(action, store.get().fields);
      },
      reopen(): void {
        store.set({ answered: false });
        // A control that is off loses the focus to the page itself.
        const page = used?.ownerDocument;
        if (page && (page.activeElement ?? page.body) === page.body) {
          used?.focus();
        }
        used = undefined;
      },
      isAnswered: (): boolean => store.get().answered,
    };
  },
  slots: (slot) => ({
    root: slot({
      role: "group",
      attrs: ({ request, answered }: StepState) => ({
        "aria-label": request?.interface.title,
        "data-answered": answered ? "" : undefined,
      }),
    }),
    // The id tells two fields apart.
    field: slot<{ id: string; name: string }>({
      props: { id: "id", name: "string" },
      attrs: (state: StepState) => (state.answered ? { disabled: "" } : {}),
      on: {
        input: (event, { api, props }) =>
          api.setField(props.name, (event.target as HTMLInputElement).value),
        // The UI SDK gives no key that an input method is still using.
        keydown: (event, { api, store }) => {
          if (event.key !== "Enter") return;
          const primary = store
            .get()
            .request?.interface.actions.find(
              ({ emphasis }) => emphasis === "primary",
            );
          if (primary === undefined) return;
          event.preventDefault();
          api.answer(primary.id);
        },
      },
    }),
    action: slot<{ value: string }>({
      props: { value: "string" },
      attrs: (state: StepState) =>
        state.answered ? { type: "button", disabled: "" } : { type: "button" },
      press: ({ api, props }) => api.answer(props.value),
    }),
  }),
  agent: { actions: ["answerRequest"] },
  // The declarations of the UI SDK are not written for `exactOptionalPropertyTypes`.
}) as ((options: StepOptions & { id: string }) => StepInstance) &
  Pick<Primitive, "options" | "slots">;

/** The element of a step, which sends an `answer` event with a `StepAnswer`. */
export type CeremonyStepElement = HTMLElement & {
  request: StepRequest | undefined;
  agentAnswers: boolean;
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
      api: ["answerRequest", "answer", "setField", "reopen", "isAnswered"],
    },
    field: {
      tag: "ceremony-step-field",
      target: (element) => element.querySelector("input"),
    },
    action: { tag: "ceremony-step-action", target: wrappedButton },
  });
}
