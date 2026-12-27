/**
 * The harness with every flow in it: the page has a link to each, says which
 * flow and which run it is on, and plays a world for each flow. That world does
 * as a person hopes until one of the page's other buttons, or a second choice of
 * a step, has it do otherwise, and between them every interface comes up. What the browser draws is checked in
 * `tests/browser/kernel-flows.spec.ts` and by Bombadil.
 *
 * How a page and the harness speak of a flow: its name is that of
 * `examples/kernel/flows.json`, in the address as `/?flow=<name>` and in what
 * the page sends as `/api/advance?flow=<name>` and `/api/world?flow=<name>`. The
 * page of an address without one is that of the GitHub App. Every answer of the
 * harness carries `run`, which no other run of any flow has.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  mayCome,
  type FlowModels,
  type Seen,
} from "../../examples/kernel/transitions.js";
import { derive, type InterfaceSpec } from "../../src/kernel/index.js";
import { flows } from "./comes-after.js";
import { options } from "./support.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const models = JSON.parse(
  readFileSync(`${root}examples/kernel/flows.json`, "utf8"),
) as FlowModels;

let origin = "";
let stop = async (): Promise<void> => undefined;

before(async () => {
  const reserved = createServer().listen(0, "127.0.0.1");
  await once(reserved, "listening");
  const { port } = reserved.address() as AddressInfo;
  reserved.close();
  await once(reserved, "close");
  const child = spawn(
    process.execPath,
    ["--import", "tsx", `${root}examples/kernel/server.ts`],
    {
      cwd: root,
      env: { ...process.env, PORT: String(port) },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const exited = once(child, "exit");
  stop = async () => {
    child.kill();
    await exited;
  };
  await Promise.race([
    once(createInterface({ input: child.stdout }), "line"),
    exited.then(() => Promise.reject(new Error("the harness did not start"))),
  ]);
  origin = `http://127.0.0.1:${port}`;
});
after(() => stop());

const pageOf = async (flow: string): Promise<string> => {
  const response = await fetch(`${origin}/?flow=${flow}`);
  assert.equal(response.status, 200);
  return response.text();
};

/** What an element's start tag says, by the name of the attribute. */
const attributesOf = (tag: string): Record<string, string> =>
  Object.fromEntries(
    [...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [
      name as string,
      value as string,
    ]),
  );
const tagsOf = (html: string, name: string): Record<string, string>[] =>
  [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, "g"))].map(([tag]) =>
    attributesOf(tag),
  );

/** The flow a link leads to. */
const leadsTo = ({ href = "" }: Record<string, string>): string | null =>
  new URL(href.replaceAll("&amp;", "&"), origin).searchParams.get("flow");

for (const name of Object.keys(flows)) {
  test(`${name}: its page says which flow it is on, and links to every flow`, async () => {
    const html = await pageOf(name);
    assert.equal(tagsOf(html, "body")[0]?.["data-flow"], name);
    const links = tagsOf(html, "a").filter((link) => leadsTo(link) !== null);
    assert.deepEqual(links.map(leadsTo).sort(), Object.keys(flows).sort());
    assert.deepEqual(
      links.filter((link) => link["aria-current"] === "page").map(leadsTo),
      [name],
    );
  });
}

test("a page without a flow in its address is that of the GitHub App", async () => {
  const response = await fetch(`${origin}/`);
  const [body] = tagsOf(await response.text(), "body");
  assert.equal(body?.["data-flow"], "githubAppAccess");
});

test("the harness has no page and takes no answer for a flow there is not", async () => {
  for (const flow of ["nothing", "constructor", "__proto__"]) {
    const page = await fetch(`${origin}/?flow=${flow}`);
    assert.equal(page.status, 404, `the page of ${flow}`);
    const answer = await fetch(`${origin}/api/advance?flow=${flow}`, {
      method: "POST",
      body: "{}",
    });
    assert.equal(answer.status, 404, `an answer for ${flow}`);
  }
});

interface Status {
  readonly status: string;
  /** Which run this is. It changes with a new run and with nothing else. */
  readonly run?: string | number;
  readonly ending?: string;
  readonly request?: {
    readonly requestId: string;
    readonly operator: string;
    readonly interface: InterfaceSpec;
  };
}

/** Send what the page would, and ask again while another caller is on the run. */
async function post(
  flow: string,
  path: "advance" | "world",
  body: object,
): Promise<Status> {
  for (let sent = body, to: string = path; ; to = "advance") {
    const response = await fetch(`${origin}/api/${to}?flow=${flow}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sent),
    });
    assert.equal(response.status, 200, `${to} of ${flow}`);
    const status = (await response.json()) as Status;
    if (status.status !== "busy") return status;
    if (path === "world") sent = {};
  }
}

/** What the page would say of itself with this status. */
const seen = (flow: string, status: Status): Seen => ({
  flow,
  run: String(status.run ?? ""),
  request: status.request?.requestId ?? "",
  operator: status.request?.operator ?? "",
  ending:
    status.status === "success"
      ? "success"
      : status.status === "failed"
        ? (status.ending ?? "")
        : "",
});

/** The answer of a person who takes this action and types nothing. */
const taking = (status: Status, action: string): object => ({
  requestId: status.request?.requestId,
  action,
  fields: {},
});

for (const [name, ceremony] of Object.entries(flows)) {
  test(`${name}: from nothing, whoever takes each step's first choice is connected by the longest way there is`, async () => {
    let status = await post(name, "world", { event: "new-account" });
    const shown: string[] = [];
    while (status.status === "awaiting" && shown.length < 20) {
      const { operator, interface: spec } = status.request ?? {};
      shown.push(operator ?? "");
      const primary = spec?.actions.find(
        ({ emphasis }) => emphasis === "primary",
      );
      assert.ok(primary !== undefined, `${operator} has no first choice`);
      status = await post(name, "advance", taking(status, primary.id));
    }
    assert.equal(status.status, "success");
    const ways = derive(ceremony, { faultDepth: 1 })
      .paths.filter((path) => path.status === "success")
      .map((path) => path.interfaces);
    const longest = Math.max(...ways.map((way) => way.length));
    assert.ok(
      ways.some((way) => way.length === longest && way.join() === shown.join()),
      `${shown.join(", ") || "nothing"} was shown`,
    );
  });
}

test("no two flows share a run, and a run is another one only after somebody starts one", async () => {
  const runs = new Set<string>();
  for (const name of Object.keys(flows)) {
    const known = await post(name, "world", { event: "new-account" });
    assert.ok(known.run !== undefined, `the harness names no run of ${name}`);
    assert.equal((await post(name, "advance", {})).run, known.run);
    const next = await post(name, "world", { event: "new-run" });
    for (const { run } of [known, next]) {
      assert.ok(!runs.has(String(run)), `${name} has a run of another`);
      runs.add(String(run));
    }
    // Going on with one flow leaves the runs of the others as they are.
    const other = Object.keys(flows).find((flow) => flow !== name) as string;
    const left = await post(other, "advance", {});
    await post(name, "world", { event: "new-account" });
    assert.deepEqual(await post(other, "advance", {}), left);
  }
});

/** The same choices on every run. */
function dice(seed: number): (bound: number) => number {
  let state = seed >>> 0;
  return (bound) => {
    // Numerical Recipes' generator, whose high bits are the better ones.
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * bound);
  };
}

/** How many times the page of one flow is clicked at most. */
const CLICKS = 3_000;

for (const [index, name] of Object.keys(flows).entries()) {
  test(`${name}: whoever clicks about comes to every interface, to success and to another ending, and only where the kernel allows`, async () => {
    const model = models[name];
    assert.ok(model !== undefined, `flows.json says nothing of ${name}`);
    const events = tagsOf(await pageOf(name), "button").flatMap((button) =>
      button["data-world"] === undefined ? [] : [button["data-world"]],
    );
    for (const event of ["new-run", "new-account"]) {
      assert.ok(events.includes(event), `the page has no ${event}`);
    }
    const roll = dice(options.seed + index);
    const missing = new Set([
      ...model.interfaces,
      ...model.interfaces.map((id) => `after ${id}`),
      "success",
      "another ending",
    ]);
    let status = await post(name, "world", { event: "new-account" });
    let last = seen(name, status);
    for (let click = 0; click < CLICKS && missing.size > 0; click += 1) {
      const actions = status.request?.interface.actions ?? [];
      const starts = roll(2) === 0 ? "new-run" : "new-account";
      status =
        actions.length > 0 && roll(4) !== 0
          ? await post(
              name,
              "advance",
              taking(status, actions[roll(actions.length)]?.id ?? ""),
            )
          : await post(name, "world", {
              event:
                actions.length === 0 ? starts : events[roll(events.length)],
            });
      if (status.status === "waiting") continue;
      const now = seen(name, status);
      const from = last.operator || last.ending;
      const to = now.operator || now.ending;
      assert.ok(
        mayCome(models, last, now),
        `${to} came after ${from}, in run ${now.run} after run ${last.run}`,
      );
      missing.delete(now.operator);
      if (last.run === now.run && last.request !== now.request) {
        missing.delete(`after ${last.operator}`);
      }
      if (now.ending !== "") {
        missing.delete(now.ending === "success" ? "success" : "another ending");
      }
      last = now;
    }
    assert.deepEqual([...missing], [], `not reached in ${CLICKS} clicks`);
  });
}
