/**
 * One GitHub connection on the kernel, as a page goes through it: what the host
 * last said of the run, when to ask it again and what an answer came to. No
 * markup and no framework; `kernel-connection.tsx` draws it.
 *
 * The page asks when a person does something and when the host has named a
 * moment, and otherwise not at all.
 */
import type { RunStatus } from "../kernel/run.js";

type Awaiting = Extract<RunStatus, { readonly status: "awaiting" }>;

/**
 * What the routes answer: a `RunStatus`, with a bound for each shown value and
 * whether an agent on the page may answer.
 */
export type KernelRunStatus =
  | Exclude<RunStatus, Awaiting>
  | (Awaiting & {
      readonly request: {
        readonly longest?: Readonly<Record<string, number>>;
        readonly agentAnswers?: boolean;
      };
    });

export interface KernelRunView {
  /** What the run is at. Absent until the host has answered. */
  readonly status?: KernelRunStatus;
  readonly runId?: string;
  /** What went wrong between this page and the host. */
  readonly alert?: string;
  /** Without a status: what the person can do about it. */
  readonly offers?: "try again" | "start again" | "sign in";
  /** When a waiting run goes on, on the clock of this page. */
  readonly goesOnAt?: number;
}

export interface KernelRunOptions {
  /** Where the host has the routes. */
  readonly path?: string | undefined;
  /** Goes on with this run. Without it, with the one the session has or a new one. */
  readonly runId?: string | undefined;
  /** Told the run the page is on, whenever it is another one. */
  onRun?(runId: string): void;
  /** Sends the browser to a page of the host. */
  leave?(address: string): void;
}

export interface KernelRun {
  getState(): KernelRunView;
  subscribe(changed: () => void): () => void;
  /** Asks where the run stands, or begins one where the page has none. */
  start(): void;
  /** Forgets what is shown and asks nothing more, until the next `start`. */
  stop(): void;
  /** Does again what failed, or begins a new run where one is over. */
  again(): void;
  /**
   * Answers the open request. Resolves to whether that is done with: where it is
   * not, the request is still open and can be answered again.
   */
  answer(
    action: string,
    fields: Readonly<Record<string, string>>,
  ): Promise<boolean>;
}

/** The first wait before the page asks again unbidden; each is twice the last. */
const LEAST_MS = 1_000;
/** The longest such wait while another caller has the run. */
const BUSY_MS = 5_000;
/** The longest such wait for a moment that has passed on this page's clock. */
const LATE_MS = 60_000;
/** The longest a timer can be set for; a longer one goes off at once. */
const TIMER_MS = 2 ** 31 - 1;
/** How long the host may take. It waits for GitHub, and for other callers. */
const ANSWER_MS = 60_000;
/** After this long, a page that has not been left can be left again. */
const LEAVING_MS = 10_000;

const STATUSES: ReadonlySet<string> = new Set([
  "success",
  "failed",
  "awaiting",
  "waiting",
  "busy",
] satisfies RunStatus["status"][]);

interface Ask {
  readonly path: string;
  /** What is posted. Without it the page only asks. */
  readonly body?: unknown;
}

type Failure = "silent" | "crowded" | "refused" | "signed-out";
type Answer =
  | {
      readonly status: KernelRunStatus;
      readonly runId: string;
    }
  | { readonly failure: Failure };

const PROBLEMS: Readonly<
  Record<Failure, Pick<KernelRunView, "alert" | "offers">>
> = {
  silent: {
    alert: "The server did not answer. Check your connection.",
    offers: "try again",
  },
  crowded: {
    alert: "The server has had too many requests. Wait a minute.",
    offers: "try again",
  },
  refused: {
    alert: "This connection is not yours to go on with, or it is gone.",
    offers: "start again",
  },
  "signed-out": {
    alert: "You are signed out. Sign in to go on with the connection.",
    offers: "sign in",
  },
};

export function createKernelRun(options: KernelRunOptions = {}): KernelRun {
  const base = options.path ?? "/api/v1/kernel/github/";
  const leave =
    options.leave ?? ((address: string) => window.location.assign(address));
  const listeners = new Set<() => void>();
  let view: KernelRunView = {};
  let runId = options.runId;
  /** What failed, for the person to have done again. */
  let failed: Ask | undefined;
  /**
   * Counts what the person or the page has set out to do. An answer to anything
   * but the last of it is out of date, and is dropped.
   */
  let turn = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** How far the host's clock was ahead of this page's at the last answer. */
  let ahead = 0;

  /** How long it is until a moment on the host's clock. */
  const until = (at: number): number => at - (Date.now() + ahead);
  const set = (next: KernelRunView): void => {
    view = next;
    for (const changed of [...listeners]) changed();
  };
  const next = (): number => {
    clearTimeout(timer);
    return (turn += 1);
  };
  /** Resolves after a while, unless something else is done meanwhile. */
  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      clearTimeout(timer);
      timer = setTimeout(resolve, Math.min(ms, TIMER_MS));
    });

  const send = async ({ path, body }: Ask): Promise<Answer> => {
    try {
      const response = await fetch(base + path, {
        cache: "no-store",
        credentials: "same-origin",
        signal: AbortSignal.timeout(ANSWER_MS),
        ...(body === undefined
          ? {}
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
      });
      if (response.status === 401) return { failure: "signed-out" };
      if (response.status === 429) return { failure: "crowded" };
      if (response.status >= 400 && response.status < 500) {
        // A conflict is over by the time it is asked again.
        return { failure: response.status === 409 ? "silent" : "refused" };
      }
      if (!response.ok) return { failure: "silent" };
      // In whole seconds, rounded down: the page is never early by this.
      const date = Date.parse(response.headers.get("date") ?? "");
      ahead = Number.isNaN(date) ? 0 : date - Date.now();
      const status = (await response.json()) as KernelRunStatus & {
        readonly runId: string;
      };
      return STATUSES.has(status.status)
        ? { status, runId: status.runId }
        : { failure: "silent" };
    } catch {
      return { failure: "silent" };
    }
  };

  const whereItStands = (): Ask =>
    runId === undefined
      ? { path: "runs", body: {} }
      : { path: `runs/${encodeURIComponent(runId)}` };

  /** Asks where the run stands at the moment the host has named. */
  const watch = async (
    shown: Extract<
      KernelRunStatus,
      { readonly status: "awaiting" | "waiting" }
    >,
  ): Promise<void> => {
    const mine = turn;
    let at = shown.wakeAt;
    let least = LEAST_MS;
    while (at !== undefined) {
      await pause(Math.max(least, until(at)));
      if (mine !== turn) return;
      const answer = await send(whereItStands());
      if (mine !== turn) return;
      least = Math.min(2 * least, LATE_MS);
      if ("failure" in answer) {
        const { failure } = answer;
        if (failure === "refused" || failure === "signed-out") {
          return problem(failure, whereItStands());
        }
        continue;
      }
      const { status } = answer;
      if (status.status === "busy") continue;
      // Nothing is drawn again, so what a person has typed stays.
      const same =
        status.status === "awaiting" &&
        shown.status === "awaiting" &&
        status.request.requestId === shown.request.requestId;
      if (!same) return show(answer);
      at = status.wakeAt;
    }
  };

  const enter = (id: string): void => {
    if (id === runId && view.runId === id) return;
    runId = id;
    options.onRun?.(id);
  };

  const show = (answer: Extract<Answer, { readonly runId: string }>): void => {
    const { status } = answer;
    enter(answer.runId);
    set({
      status,
      runId: answer.runId,
      ...(status.status === "waiting"
        ? { goesOnAt: Date.now() + until(status.wakeAt) }
        : {}),
    });
    if (status.status === "awaiting" || status.status === "waiting") {
      void watch(status);
    }
  };

  const problem = (failure: Failure, ask: Ask): void => {
    next();
    failed = ask;
    set({ ...PROBLEMS[failure] });
  };

  /**
   * Has the host do `ask`, however often it takes while another caller has the
   * run. Answers what failed, if that was still of interest.
   */
  const carryOut = async (
    ask: Ask,
  ): Promise<{ failure?: Failure; dropped?: true }> => {
    const mine = next();
    let least = LEAST_MS;
    for (;;) {
      const answer = await send(ask);
      if (mine !== turn) return { dropped: true };
      if ("failure" in answer) return answer;
      const { status } = answer;
      if (status.status !== "busy") {
        show(answer);
        return {};
      }
      enter(answer.runId);
      set({ status, runId: answer.runId });
      // A run that was begun is there by now. Nothing took an answer, so an
      // answer is given again.
      if (ask.path === "runs") ask = whereItStands();
      await pause(Math.max(least, Math.min(until(status.until), BUSY_MS)));
      if (mine !== turn) return { dropped: true };
      least = Math.min(2 * least, BUSY_MS);
    }
  };

  const look = async (ask: Ask): Promise<void> => {
    set({});
    const { failure } = await carryOut(ask);
    if (failure !== undefined) problem(failure, ask);
  };

  return {
    getState: () => view,
    subscribe: (changed) => {
      listeners.add(changed);
      return () => void listeners.delete(changed);
    },
    start: () => void look(whereItStands()),
    stop: () => {
      next();
      set({});
    },
    again: () => {
      const { offers } = view;
      const ask = failed;
      failed = undefined;
      if (offers === "try again" && ask !== undefined) return void look(ask);
      runId = undefined;
      void look(whereItStands());
    },
    answer: async (action, fields) => {
      const { alert: _, ...open } = view;
      const { status } = open;
      if (status?.status !== "awaiting") return true;
      const { requestId, interface: spec } = status.request;
      if (spec.actions.find(({ id }) => id === action)?.leavesPage) {
        const mine = turn;
        leave(`${base}runs/${open.runId}/human`);
        await new Promise((resolve) => setTimeout(resolve, LEAVING_MS));
        return mine !== turn;
      }
      if (view.alert !== undefined) set(open);
      const { failure, dropped } = await carryOut({
        path: `runs/${open.runId}/answer`,
        body: {
          requestId,
          action,
          ...(Object.keys(fields).length > 0 ? { fields } : {}),
        },
      });
      if (dropped || failure === undefined) return true;
      if (failure === "signed-out") {
        problem(failure, whereItStands());
        return true;
      }
      let alert = `${PROBLEMS[failure].alert} Then answer again.`;
      if (failure === "refused") {
        // The host refuses what was answered, or this person altogether.
        const stands = await carryOut(whereItStands());
        if (stands.dropped) return true;
        if (stands.failure !== undefined) {
          problem(stands.failure, whereItStands());
          return true;
        }
        const now = view.status;
        if (now?.status !== "awaiting" || now.request.requestId !== requestId) {
          return true;
        }
        alert =
          (spec.fields ?? []).length > 0
            ? "That account cannot be connected here. Check its name, or name another one."
            : "The server did not take that answer.";
        set({ ...view, alert });
        return false;
      }
      // What was shown is still there, with its moment.
      set({ ...open, alert });
      void watch(status);
      return false;
    },
  };
}
