import type { CompletionResult } from "../adapter.js";
import type { HandoffPort, HandoffRecord } from "../ports.js";

/*
 * Who settled the handoff a completion is for. An adapter is given the
 * handoff port and may settle its handoff before it answers; the store settles
 * a handoff once, so the command layer must not settle it again and must show
 * the state the store holds. What an adapter says about it
 * (`CompletionResult.handoffSettled`) can be forgotten, so the port it is
 * given notes what the store did.
 */

export type HandoffHandle = {
  handoffRef: string;
  generation: number;
  /** The attempt holding the handoff's claim, presented when the handoff is settled. */
  attempt?: string | undefined;
};

export type WatchedHandoff = HandoffHandle & {
  /** The handoff port of this one call, for the adapter and for the command layer. */
  port: HandoffPort;
  /** The state this call settled the handoff to; undefined while it has settled nothing. */
  settled(): HandoffRecord["state"] | undefined;
};

/**
 * The handoff port for one completion of `handle`. Settling another handoff,
 * or a settling the store refuses, notes nothing: a call that found the
 * handoff settled by someone else has no answer to give for it. A settling
 * without an attempt is made as this call's attempt, so an adapter whose claim
 * passed to another submission cannot settle what that one is working.
 */
export function watchHandoff(
  handoffs: HandoffPort,
  handle: HandoffHandle,
): WatchedHandoff {
  let settled: HandoffRecord["state"] | undefined;
  return {
    ...handle,
    settled: () => settled,
    port: {
      issue: (...args) => handoffs.issue(...args),
      present: (...args) => handoffs.present(...args),
      resolveCorrelation: (...args) => handoffs.resolveCorrelation(...args),
      claim: (...args) => handoffs.claim(...args),
      release: (...args) => handoffs.release(...args),
      cancelAll: (...args) => handoffs.cancelAll(...args),
      async complete(handoffRef, generation, state, attempt) {
        if (handoffRef !== handle.handoffRef)
          return handoffs.complete(handoffRef, generation, state, attempt);
        const record = await handoffs.complete(
          handoffRef,
          generation,
          state,
          attempt ?? handle.attempt,
        );
        settled = record.state;
        return record;
      },
    },
  };
}

/**
 * An adapter's answer, held to how it settled the handoff. One settled as
 * anything but completed cannot sign the person in, so a complete answer for
 * it is a refusal. It keeps the reference of what the adapter stored, so that
 * can be dropped.
 */
export function withinSettling(
  answer: CompletionResult,
  handoff: WatchedHandoff,
): CompletionResult {
  const settled = handoff.settled();
  if (answer.state !== "complete" || !settled || settled === "completed")
    return answer;
  return {
    state: "denied",
    claims: [],
    ...(answer.credentialRef ? { credentialRef: answer.credentialRef } : {}),
  };
}
