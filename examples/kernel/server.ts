/**
 * A small host for every flow the kernel declares, for exercising them in a
 * real browser. What each flow connects to is a double that lives in this
 * process (`world.ts`); the journals and the vaults are in memory. Each flow has
 * a run of its own, which stays where it is while the page is on another. The
 * page can also play the environment: take away what a run rests on, have the
 * next step end another way, or start a new run on what is left or on nothing.
 * With `&alone` in its address it has no links to the other flows, so whoever
 * explores it stays on its own.
 *
 * A step that waits on something outside the page closes after a while. The
 * kernel holds no timer, so this host wakes the run at that moment, whether or
 * not a page is open.
 */
import { createServer } from "node:http";
import { build } from "esbuild";
import {
  advance,
  defineCeremony,
  memoryJournal,
  memoryVault,
  type Ceremony,
  type InterfaceRequest,
  type JournalEntry,
  type RunStatus,
} from "../../src/kernel/index.js";
import { SHEET_STYLE } from "../../src/kernel/interface/sheet.js";
import { agentMayAnswer } from "../../src/kernel/ui/agent.js";
import { flows } from "./flows.js";
import { FONT_STACKS, isFontStack, type FontStack } from "./fonts.js";
import { words } from "./values.js";
import { wakeAt } from "./wake.js";
import { World, type PageAnswer } from "./world.js";

/** The flow of a page whose address names none. */
const FIRST = "githubAppAccess";

/** `flow`, with `HAND_OFF_MS` milliseconds for each step that has a deadline. */
function hurried(flow: Ceremony): Ceremony {
  if (process.env.HAND_OFF_MS === undefined) return flow;
  const after = Number(process.env.HAND_OFF_MS);
  return defineCeremony({
    ...flow,
    operators: Object.fromEntries(
      Object.entries(flow.operators).map(([id, step]) => [
        id,
        step.expires === undefined
          ? step
          : { ...step, expires: { ...step.expires, after } },
      ]),
    ),
  } as never) as unknown as Ceremony;
}

/** What the page draws for one shown fact: its words, and their bound. */
export interface ShownValue {
  readonly text: string;
  readonly longest: number;
}

/** A request as the page gets it: the words of each value, never the value. */
export type PageRequest = Omit<InterfaceRequest, "shows"> & {
  readonly shown: Readonly<Record<string, ShownValue>>;
  /** Whether an agent on the page may answer. */
  readonly agentAnswers: boolean;
};

/** Something that happens outside the page, as a button of the page has it. */
interface WorldEvent {
  readonly label: string;
  readonly happen: () => void;
}

/** What the loss of a fact is called, where there is a better name for it. */
const LOSSES: Readonly<
  Record<string, readonly [event: string, label: string]>
> = {
  token: ["expire-token", "Token expires"],
  installation: ["remove-installation", "Installation removed"],
  app: ["delete-app", "App deleted"],
};

/** "accessToken" as "Access token is gone". */
const isGone = (fact: string): string => {
  const said = fact.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`);
  return `${said.charAt(0).toUpperCase()}${said.slice(1)} is gone`;
};

/** One flow in the harness: its world, and the run the page is on. */
class Played {
  readonly #name: string;
  readonly #ceremony: Ceremony;
  readonly #vault = new Map<string, unknown>();
  readonly #world: World;
  #entries: JournalEntry[] = [];
  #run = 1;
  #answers = 0;
  /** Wakes the run when its open request closes. */
  #timer: ReturnType<typeof setTimeout> | undefined;
  #last: Promise<unknown> = Promise.resolve();
  /** By the name the page has for it, in the order of the page's buttons. */
  readonly events: ReadonlyMap<string, WorldEvent>;

  constructor(name: string, flow: Ceremony) {
    this.#name = name;
    this.#ceremony = hurried(flow);
    const world = new World(this.#ceremony, this.#vault);
    this.#world = world;
    this.events = new Map<string, WorldEvent>([
      ...world.losable.map((fact): [string, WorldEvent] => {
        const [event, label] = LOSSES[fact] ?? [`lose-${fact}`, isGone(fact)];
        return [event, { label, happen: () => world.lose(fact) }];
      }),
      [
        "turn",
        { label: "The next step ends another way", happen: () => world.turn() },
      ],
      [
        "new-run",
        {
          label: "Start a new run",
          happen: () => {
            world.nextRun();
            this.#begin();
          },
        },
      ],
      [
        "new-account",
        {
          label: "Start with a new account",
          happen: () => {
            world.startOver();
            this.#begin();
          },
        },
      ],
    ]);
  }

  /** How many answers the page gave to a request that was open. */
  get answers(): number {
    return this.#answers;
  }

  get title(): string {
    return this.#ceremony.title;
  }

  /** Go on with the run, with what the page sent. */
  answer(page: PageAnswer): Promise<unknown> {
    return this.#inTurn(() => this.#step(page));
  }

  /** Let something happen and see where that leaves the run. */
  disturb(event: string): Promise<unknown> {
    return this.#inTurn(() => {
      this.events.get(event)?.happen();
      return this.#step({});
    });
  }

  close(): void {
    clearTimeout(this.#timer);
  }

  #begin(): void {
    this.#entries = [];
    this.#run += 1;
  }

  /**
   * Do `work` once everything asked for before it is done. Pages and the timer
   * share one run, and two calls that go on with it at once race for its journal.
   */
  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#last.then(work);
    this.#last = done.catch(() => undefined);
    return done;
  }

  /** Go on with the run with nobody asking. This also sets the next timer. */
  #wake(): void {
    this.answer({}).catch((error: unknown) => {
      console.error(`the run of ${this.#name} could not be woken:`, error);
    });
  }

  async #step(page: PageAnswer): Promise<unknown> {
    const run = `${this.#name}-${this.#run}`;
    const deps = {
      runId: run,
      adapters: this.#world.adapters(),
      journal: memoryJournal(this.#entries),
      vault: memoryVault(this.#vault),
    };
    const open = await advance(this.#ceremony, deps);
    // An answer to a request that is not open any more changes nothing.
    const answer =
      open.status === "awaiting" && page.requestId === open.request.requestId
        ? await this.#world.answer(open.request.operator, page)
        : undefined;
    if (answer !== undefined) this.#answers += 1;
    const status: RunStatus =
      answer === undefined ? open : await advance(this.#ceremony, deps, answer);
    const next =
      status.status === "awaiting" || status.status === "waiting"
        ? status.wakeAt
        : status.status === "busy"
          ? status.until
          : undefined;
    clearTimeout(this.#timer);
    this.#timer =
      next === undefined ? undefined : wakeAt(next, () => this.#wake());
    if (status.status === "failed") {
      const { failure, leftBehind } = status;
      const ending =
        failure.kind === "terminal" ? failure.reason : failure.kind;
      return { status: "failed", run, ending, leftBehind };
    }
    return status.status === "awaiting"
      ? { ...status, run, request: this.#forPage(status.request) }
      : { ...status, run };
  }

  /**
   * The layout is proved for values up to their fact's bound, so a longer one
   * is refused here: it is neither sent nor cut short.
   */
  #forPage({ shows, ...request }: InterfaceRequest): PageRequest {
    const shown = Object.entries(shows).map(([name, value]) => {
      const text = words[name]?.(value);
      const longest = this.#ceremony.facts[name]?.longest;
      if (
        text === undefined ||
        longest === undefined ||
        text.length > longest
      ) {
        throw new Error(`"${name}" has no words that fit its bound`);
      }
      return [name, { text, longest }] as const;
    });
    return {
      ...request,
      shown: Object.fromEntries(shown),
      agentAnswers: agentMayAnswer(this.#ceremony, request.operator),
    };
  }
}

const played: ReadonlyMap<string, Played> = new Map(
  Object.entries(flows).map(([name, flow]) => [name, new Played(name, flow)]),
);

/** A size in the step's text, which grows with the text scale. */
const scaled = (pixels: number): string => `calc(${pixels}px * var(--scale))`;

// The sizes the layout is proved for are written from its own numbers.
const { titleFont, bodyFont, line, button, control } = SHEET_STYLE;

/** The page's links to every flow, in the font it has. */
const links = (
  name: string,
  font: FontStack,
): string => `<nav id="flows" aria-label="Flows">
      <ul>
${[...played]
  .map(
    ([other, { title }]) =>
      `        <li><a href="/?font=${font}&amp;flow=${other}"${other === name ? ' aria-current="page"' : ""}>${title}</a></li>\n`,
  )
  .join("")}      </ul>
    </nav>`;

/** The page of one flow. */
const page = (
  name: string,
  flow: Played,
  font: FontStack,
  alone: boolean,
): string => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${flow.title} - Ceremony kernel harness</title>
    <style>
      * { box-sizing: border-box; margin: 0; }
      body { font-family: ${FONT_STACKS[font]}; background: #f6f5f1; color: #1b1b18; }
      #stage { position: relative; width: 100%; background: #fff; --scale: 1; font-size: ${scaled(bodyFont)}; line-height: ${line}; overflow: hidden; }
      #stage h1 { font-size: ${scaled(titleFont)}; line-height: ${line}; font-weight: 600; overflow-wrap: anywhere; }
      #stage p { overflow-wrap: anywhere; }
      /* A shown value fills each line, as the layout counts it. */
      #stage [data-box^="shows:"] { line-break: anywhere; }
      #stage label { display: block; height: 100%; }
      #stage input { display: block; width: 100%; height: max(${control.height}px, ${scaled(control.height)}); margin-top: ${control.gap}px; font: inherit; padding: 0 12px; border: 1px solid #77756c; border-radius: 6px; }
      #stage button { width: 100%; height: 100%; font: inherit; line-height: ${line}; padding: ${button.paddingBlock}px ${button.paddingInline}px; border: ${button.border}px solid #1b1b18; border-radius: 6px; background: #fff; color: inherit; overflow-wrap: anywhere; cursor: pointer; }
      #stage button[data-emphasis="primary"] { background: #1b1b18; color: #fff; }
      #stage button:disabled { opacity: 0.55; cursor: default; }
      #stage button:focus-visible, #stage input:focus-visible, #world button:focus-visible, #flows a:focus-visible { outline: 3px solid #2f6fed; outline-offset: 2px; }
      #ending, #left-behind { padding: 24px 16px 0; }
      #left-behind { padding-bottom: 24px; }
      #world { display: flex; flex-wrap: wrap; gap: 8px; padding: 16px; border-top: 1px solid #d8d6cd; }
      #world button { min-height: 44px; min-width: 44px; padding: 0 12px; font: inherit; font-size: 14px; border: 1px solid #77756c; border-radius: 6px; background: #f6f5f1; cursor: pointer; }
      #flows { padding: 16px; border-top: 1px solid #d8d6cd; }
      body[data-phase="working"] #flows { visibility: hidden; }
      #flows ul { display: flex; flex-wrap: wrap; gap: 8px; padding: 0; list-style: none; }
      #flows li { max-width: 100%; }
      #flows a { display: flex; align-items: center; min-height: 44px; min-width: 44px; padding: 4px 12px; font-size: 14px; overflow-wrap: anywhere; color: inherit; border: 1px solid transparent; border-radius: 6px; }
      #flows a[aria-current] { border-color: #77756c; font-weight: 600; }
    </style>
  </head>
  <body data-flow="${name}" data-run="" data-phase="working" data-operator="" data-ending="" data-scale="1">
    <main id="stage" aria-live="polite"></main>
    <section id="world" aria-label="What the world does">
${[...flow.events]
  .map(
    ([event, { label }]) =>
      `      <button type="button" data-world="${event}" disabled>${label}</button>\n`,
  )
  .join("")}      <button type="button" id="scale" disabled>Larger text</button>
    </section>
    ${alone ? "" : links(name, font)}
    <script type="module" src="/app.js"></script>
  </body>
</html>`;

export interface Harness {
  /** How many answers pages have given to open requests, in all flows. */
  answers(): number;
  close(): void;
}

export async function start(port: number): Promise<Harness> {
  const bundle = await build({
    entryPoints: [new URL("./app.ts", import.meta.url).pathname],
    bundle: true,
    format: "esm",
    write: false,
    platform: "browser",
    target: "es2022",
  });
  const script = bundle.outputFiles[0]?.text ?? "";
  const server = createServer((request, response) => {
    const send = (status: number, type: string, body: string): void => {
      response.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
      });
      response.end(body);
    };
    const { pathname, searchParams } = new URL(
      request.url ?? "/",
      "http://127.0.0.1",
    );
    const name = searchParams.get("flow") ?? FIRST;
    const flow = played.get(name);
    if (flow === undefined) return send(404, "text/plain", "no such flow");
    if (request.method === "GET" && pathname === "/") {
      const font = searchParams.get("font") ?? "fixed";
      return isFontStack(font)
        ? send(
            200,
            "text/html; charset=utf-8",
            page(name, flow, font, searchParams.has("alone")),
          )
        : send(404, "text/plain", "no such font stack");
    }
    if (request.method === "GET" && pathname === "/app.js") {
      return send(200, "text/javascript; charset=utf-8", script);
    }
    if (request.method !== "POST") return send(404, "text/plain", "not found");
    let raw = "";
    request.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    request.on("end", () => {
      void (async () => {
        try {
          const body = JSON.parse(raw === "" ? "{}" : raw) as PageAnswer & {
            event?: string;
          };
          const inWorld = pathname === "/api/world";
          if (!inWorld && pathname !== "/api/advance") {
            return send(404, "text/plain", "not found");
          }
          const status = await (inWorld
            ? flow.disturb(body.event ?? "")
            : flow.answer(body));
          send(200, "application/json", JSON.stringify(status));
        } catch {
          send(
            400,
            "application/json",
            JSON.stringify({ error: "bad request" }),
          );
        }
      })();
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
  return {
    answers: () =>
      [...played.values()].reduce((sum, { answers }) => sum + answers, 0),
    close: () => {
      for (const flow of played.values()) flow.close();
      server.close();
    },
  };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const port = Number(process.env.PORT ?? 4180);
  await start(port);
  console.log(`http://127.0.0.1:${port}`);
}
