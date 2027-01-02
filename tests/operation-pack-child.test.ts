/**
 * The program a pack's child process runs, started by itself: what it does
 * when Node cannot finish sending a message.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import {
  PROCESS_SOURCE,
  processIsolationArguments,
} from "../src/server/operation-pack-sandbox.js";

/**
 * Node counts what keeps the child's channel open. A send counts up only after
 * it has arranged to count down, so one that runs out of stack in between
 * leaves the count too low, and the child ends as if its work were done. That
 * takes a stack that ends within one short function, so here that function
 * throws the first time it is called with the handler still on the stack.
 */
const OUT_OF_STACK = String.raw`
const counted = Object.getPrototypeOf(process.channel);
const { refCounted } = counted;
let thrown = false;
counted.refCounted = function () {
  if (!thrown && new Error().stack.includes("operation-pack.js")) {
    thrown = true;
    throw new RangeError("Maximum call stack size exceeded");
  }
  return refCounted.call(this);
};
`;

test("a child whose handler is at the end of its stack still answers", async () => {
  const child = spawn(
    process.execPath,
    [...processIsolationArguments(64), "-e", OUT_OF_STACK + PROCESS_SOURCE],
    { stdio: ["ignore", "ignore", "ignore", "ipc"], env: {} },
  );
  const answer = await new Promise<unknown>((resolve) => {
    child.on("exit", (code) => resolve({ exit: code }));
    child.on("message", (message: { kind: string; id: number }) => {
      if (message.kind !== "request") return resolve(message);
      // Later than the child's last write, when only the count keeps it.
      setTimeout(() => {
        const { id } = message;
        if (child.connected)
          child.send({ kind: "settle", id, ok: true, text: '{"status":200}' });
      }, 200);
    });
    child.send({
      // The first request is too large to be written at once.
      source: `const operations = { ask: { async run(input, ceremony) {
        const url = "https://x.example/";
        ceremony.fetch({ url, body: "a".repeat(4_000_000) }).catch(() => {});
        const { status } = await ceremony.fetch({ url });
        return { outputs: { status } };
      } } };`,
      entry: "run",
      operation: "ask",
      input: "null",
      outputChars: 1024,
      timeoutMs: 10_000,
    });
  });
  child.removeAllListeners("exit").kill("SIGKILL");
  assert.deepEqual(answer, {
    kind: "done",
    text: '{"outputs":{"status":200}}',
  });
});
