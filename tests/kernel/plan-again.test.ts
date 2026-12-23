/**
 * A question put to the planner a second time is answered without a search.
 * plan-cache.test.ts covers how many answers are kept, and takes far longer.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { plan, type Ceremony, type Compiled } from "../../src/kernel/index.js";
import { githubAppAccess } from "../../src/kernel/flows/index.js";

test("the planner searches once for a question asked twice, plan or no plan", () => {
  const { compiled } = githubAppAccess as unknown as Ceremony;
  let reads = 0;
  const counted: Compiled = {
    ...compiled,
    get operators() {
      reads += 1;
      return compiled.operators;
    },
  };
  const searched = (held: number, usable: number): boolean => {
    const before = reads;
    const answer = plan(counted, held, usable);
    assert.deepEqual(answer, plan(compiled, held, usable));
    return reads !== before;
  };
  const { allOperators } = compiled;
  assert.equal(searched(0, allOperators), true);
  assert.equal(searched(0, 0), true);
  assert.equal(searched(1, allOperators), true);
  assert.equal(searched(0, allOperators), false);
  assert.equal(searched(0, 0), false);
  assert.equal(plan(counted, 0, 0), null);
});
