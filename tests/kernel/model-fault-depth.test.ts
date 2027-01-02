/**
 * `faultDepth` leaves out every run in which more things go wrong. What only
 * such a run shows, an outcome or a violation, is no part of the result.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  absorb,
  check,
  decide,
  type Ceremony,
  type Controller,
} from "../../src/kernel/index.js";
import {
  githubAppAccess,
  passkey,
  totpEnrolment,
} from "../../src/kernel/flows/index.js";

const ceremonies = {
  githubAppAccess,
  passkey,
  totpEnrolment,
} as unknown as Record<string, Ceremony>;

for (const [name, ceremony] of Object.entries(ceremonies)) {
  test(`${name}: an outcome that is itself a fault is seen only where a fault is allowed`, () => {
    const faulty = ceremony.compiled.operators.flatMap((op) =>
      op.outcomes
        .filter(({ kind }) => kind !== "established" && kind !== "invalidates")
        .map(({ tag }) => `${op.id}.${tag}`),
    );
    assert.ok(faulty.length > 0);
    const unseen = (faultDepth: number): string[] => {
      const { outcomesUnseen } = check(ceremony, { faultDepth });
      return faulty.filter((outcome) => outcomesUnseen.includes(outcome));
    };
    assert.deepEqual(unseen(0), faulty);
    assert.ok(unseen(1).length < faulty.length);
  });
}

test("a violation only a fault can show is reported only where a fault is allowed", () => {
  // Nothing it learns uses up an attempt, so a step that fails changes nothing.
  const controller: Controller = {
    decide,
    absorb: (compiled, mind, observation) => ({
      ...absorb(compiled, mind, observation),
      attempts: mind.attempts,
      blocked: mind.blocked,
      why: mind.why,
      probeFailures: mind.probeFailures,
      staleReports: mind.staleReports,
    }),
  };
  const violated = (faultDepth: number): string[] =>
    check(ceremonies.totpEnrolment as Ceremony, {
      controller,
      faultDepth,
    }).violations.map((violation) => violation.property);
  assert.deepEqual(violated(0), []);
  assert.ok(violated(1).includes("terminates"));
});
