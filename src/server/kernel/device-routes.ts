/**
 * Device authorization on the kernel, for a browser.
 *
 * What its runs have in common with the runs of other connections is in `runs.ts`,
 * and with those of other OAuth flows in `oauth-runs.ts`. The person is shown an
 * address and a code, and approves elsewhere. Only the provider says that they have,
 * and only when it is asked.
 *
 * Nothing here asks by itself. Whoever asks for the run has the provider asked once,
 * where it may be asked by then, and is told when to come again. What is known of a
 * code is kept beside the run: from when the provider may be asked, how long to wait
 * between two times, and how it ended. So the next caller goes on from there, in
 * another process too, and a poll that ends nothing writes nothing to the run.
 *
 * One caller polls at a time. The others do not wait for it, and are shown the code.
 * How a code ended is kept before the run is told, and until a request of a run has
 * taken it, so that no tokens are lost to a caller who dies in between, or to the
 * deadline of the request: the next request is told. A person who changes their mind
 * here has ended the code as well, and what a poll that is out brings then is dropped.
 *
 * A code is for the session it is shown to, and is shown to nobody once it has ended.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ActorContext } from "../../core/operation-contracts.js";
import { oauthDevice } from "../../kernel/flows/catalog.js";
import { LEASE_MS, type RunStatus, type Vault } from "../../kernel/index.js";
import { boundedJson } from "../authorization.js";
import { storeJournal } from "../../kernel/store/index.js";
import { CALL_MS } from "./calls.js";
import {
  deviceOperators,
  pollDevice,
  unanswered,
  type DeviceOperators,
  type DevicePoll,
  type DeviceRequest,
} from "./device.js";
import {
  createOAuthRuns,
  nobody,
  type AdmittedOAuth,
  type KernelOAuth,
  type KernelOAuthHost,
  type KernelOAuthOptions,
  type OAuthTools,
  type Reached,
} from "./oauth-runs.js";
import { digest, unavailable, waitsFor, type Awaiting } from "./runs.js";

export const KERNEL_DEVICE_PATH = "/api/v1/kernel/device/";

/**
 * What a host says to offer the flow. `GitHubRuntimeOptions.kernelDevice`. The
 * providers are named as those of the authorization code flow are.
 */
export type KernelDeviceHost = KernelOAuthHost;

/** The fact a person is shown, and how the name of what is known of a code begins. */
const GRANT = "deviceGrant";
const REQUEST = "deviceRequest";

/**
 * How long after a caller has said that it polls the poll goes out at the latest. The
 * provider may have to be asked about itself before. The rest of the lease is for the
 * answer, which takes `CALL_MS` at most, and to keep it before anybody else may poll.
 */
const POLL_OUT_MS = LEASE_MS / 2;

/** How a code ended. */
type Ending =
  | Exclude<DevicePoll, { readonly outcome: "pending" }>
  /** The person chose this here. */
  | { readonly outcome: string };

/** What is known of a code that is shown. */
interface Known extends DeviceRequest {
  /** From when the provider may be asked. While a poll is out, when that is over. */
  readonly nextAt: number;
  /** The poll that is out. */
  readonly out?: string;
  readonly ending?: Ending;
  /** The request that is told how it ended. */
  readonly request?: string;
}

/** How a code ended, or when to ask for it again. */
type Heard = { readonly ending: Ending } | { readonly at: number };

const answerSchema = z.strictObject({
  requestId: z.string().min(1).max(300),
  action: z.string().min(1).max(100),
});

/** Codes are told apart, as one that comes late must not hide the one shown. */
const requestOf = (userCode: string): string =>
  `${REQUEST}:${digest(userCode)}`;

const codeOf = ({ request }: Awaiting): string =>
  (request.shows[GRANT] as { readonly userCode: string }).userCode;

/** How the run says that the deadline of a request has passed. */
const BY_DEADLINE = oauthDevice.operators.approveOnDevice.expires?.outcome;

const operatorsOf = (
  reached: Reached,
  { stepsOf, vaultOf }: OAuthTools,
): DeviceOperators => {
  const { admitted, clients, calls } = reached;
  const operatorsBy = (reach: typeof fetch) =>
    deviceOperators({
      ...calls,
      fetch: reach,
      keepRequest: async (request) => {
        // Nobody has entered a code that was only just given.
        const known: Known = {
          ...request,
          nextAt: Date.now() + request.interval,
        };
        await vaultOf(admitted).put(requestOf(request.userCode), known);
      },
    });
  const { startDevice } = operatorsBy(calls.fetch ?? fetch);
  return {
    ...stepsOf(reached, operatorsBy),
    startDevice: async (context) => {
      const answer = await startDevice(context);
      if (answer.outcome === "clientRejected") {
        await clients.forget(context.values.client.clientId);
      }
      return answer;
    },
  };
};

const unreached: DeviceOperators = {
  ...nobody,
  startDevice: async () => ({ outcome: "unsupported" }),
};

export function createKernelDevice(options: KernelOAuthOptions): KernelOAuth {
  const {
    approvedBy,
    askedOf,
    beginFor,
    chosen,
    clientsOf,
    goOn,
    goOnSoon,
    http,
    json,
    serverOf,
    settled,
    vaultOf,
    wake,
  } = createOAuthRuns(options, {
    flow: oauthDevice,
    name: "device",
    path: KERNEL_DEVICE_PATH,
    // A client has an address of the host, and no provider sends anybody there.
    redirectUri: options.origin + KERNEL_DEVICE_PATH,
    ownPrefixes: [GRANT, REQUEST],
    operatorsOf,
    unreached,
  });

  /** Asks the provider once, unless `isMine` says that another caller may by now. */
  const poll = async (
    admitted: AdmittedOAuth,
    known: Known,
    isMine: () => Promise<boolean>,
  ): Promise<DevicePoll> => {
    const server = await serverOf(admitted);
    if (server === undefined) return { outcome: "clientRejected" };
    const clients = clientsOf(admitted, server);
    const { policy, scopes } = admitted.provider;
    const said = await approvedBy(
      admitted,
      () =>
        pollDevice(
          {
            server,
            clients: { held: clients.held },
            redirectUri: options.origin + KERNEL_DEVICE_PATH,
            scopes,
            resource: policy.resource,
            fetch: async (input, init) => {
              // Looked at last: this caller may have been held up.
              if (!(await isMine())) {
                throw new Error("The poll is another caller's now");
              }
              return options.fetch(input, init);
            },
          },
          known,
        ),
      (answer) =>
        answer.outcome === "approved" ? answer.values.refreshToken : undefined,
    );
    if (said.outcome === "clientRejected") {
      await clients.forget(known.clientId);
    }
    return said;
  };

  /** Keeps what the poll `out` came to, unless the code has ended without it. */
  const keepHeard = async (
    vault: Vault,
    name: string,
    out: string,
    next: Known,
  ): Promise<Known | undefined> => {
    for (;;) {
      const over = await vault.version(name);
      const there = (await vault.get(name)) as Known | undefined;
      if (there?.out !== out) return there;
      if (await vault.put(name, next, over)) return next;
    }
  };

  /**
   * Whether this request was answered. One that closed by its deadline was not, and
   * one that is open may still be.
   */
  const isTaken = async (
    { actor }: AdmittedOAuth,
    requestId: string,
  ): Promise<boolean> => {
    // It names the run first, and last where the run's journal opens it.
    const parts = requestId.split(":");
    const journal = storeJournal(options.store, {
      tenant: actor.tenantId,
      runId: parts[0] ?? "",
    });
    const end = (await journal.read())
      .slice(Number(parts.at(-1)) + 1)
      .find((entry) => entry.kind === "end");
    return (
      end?.kind === "end" &&
      end.result.kind === "act" &&
      end.result.outcome !== BY_DEADLINE
    );
  };

  /**
   * What is known by now of the code this request shows, for which the provider may
   * be asked.
   */
  const hear = async (
    admitted: AdmittedOAuth,
    open: Awaiting,
  ): Promise<Heard> => {
    const vault = vaultOf(admitted);
    const name = requestOf(codeOf(open));
    const { requestId } = open.request;
    const over = await vault.version(name);
    const known = (await vault.get(name)) as Known | undefined;
    // Nobody can ask for a code nothing is known of, so the person gets another.
    if (known === undefined) return { ending: { outcome: "expired" } };
    if (known.ending !== undefined) {
      const { ending, request } = known;
      if (request === undefined || request === requestId) return { ending };
      // Another run is told of an approval, and of nothing else: it asks anew.
      const isOfRun = request.split(":")[0] === requestId.split(":")[0];
      if (
        (!isOfRun && ending.outcome !== "approved") ||
        (await isTaken(admitted, request))
      ) {
        return { ending: { outcome: "expired" } };
      }
      const mine: Known = { ...known, request: requestId };
      return (await vault.put(name, mine, over))
        ? { ending }
        : hear(admitted, open);
    }
    const now = Date.now();
    const soon = now + known.interval;
    if (now < known.nextAt) {
      const { out, nextAt } = known;
      return { at: out === undefined ? nextAt : Math.min(nextAt, soon) };
    }
    const out = randomUUID();
    // Nobody knows what a poll came to that is still out, so it counts as unanswered.
    const interval =
      known.out === undefined
        ? known.interval
        : unanswered(known.interval).interval;
    // If this caller dies, the provider still has its interval after it has read the
    // poll, which may be longer from then on.
    const { retryAfter: longer } = unanswered(interval);
    const read = POLL_OUT_MS + CALL_MS;
    const free = now + Math.max(LEASE_MS, read + longer);
    const asking: Known = { ...known, interval, out, nextAt: free };
    if (!(await vault.put(name, asking, over))) return { at: soon };
    const isMine = async (): Promise<boolean> => {
      const there = (await vault.get(name)) as Known | undefined;
      return there?.out === out && Date.now() <= now + POLL_OUT_MS;
    };

    let said: DevicePoll;
    try {
      said = await poll(admitted, asking, isMine);
    } catch {
      // An answer nobody can use, or none. If the code is over the next poll says so.
      said = unanswered(interval);
    }
    const { out: _, ...before } = asking;
    if (said.outcome === "pending") {
      const nextAt = Date.now() + said.retryAfter;
      const next = { ...before, interval: said.interval, nextAt };
      const there = await keepHeard(vault, name, out, next);
      return there?.ending === undefined
        ? { at: there?.nextAt ?? nextAt }
        : { ending: there.ending };
    }
    const ended = { ...before, ending: said, request: requestId };
    // If the store fails, the run is still to be told.
    const there = await keepHeard(vault, name, out, ended).catch(() => ended);
    return there === undefined || there.ending !== undefined
      ? { ending: there?.ending ?? { outcome: "expired" } }
      : { at: Math.min(there.nextAt, soon) };
  };

  /**
   * Tells the run how the code it shows has ended. Where the deadline of the request
   * has passed, the next request for the same code is told. What is known of the code
   * goes once one has taken it. A caller who dies before that leaves the code to a
   * later run, which finds that it is spent.
   */
  const tell = async (
    admitted: AdmittedOAuth,
    first: Awaiting,
    said: Ending,
  ): Promise<RunStatus> => {
    const userCode = codeOf(first);
    const vault = vaultOf(admitted);
    const view = askedOf(admitted).view(vault);
    const name = requestOf(userCode);
    let open = first;
    let ending = said;
    for (;;) {
      const { requestId } = open.request;
      // The run may be given another code with the same letters once it is told.
      const known = await vault.version(name);
      const shown = await view.version(GRANT);
      const grant = (await view.get(GRANT)) as { userCode: string } | undefined;
      const status = await goOnSoon(admitted, { requestId, ...ending });
      const next = status.status === "awaiting" ? status : undefined;
      if (status.status === "busy" || next?.request.requestId === requestId) {
        return status;
      }
      // The run was told, by this caller or another one.
      if (await isTaken(admitted, requestId)) {
        if (grant?.userCode === userCode) await view.delete(GRANT, shown);
        await vault.delete(name, known);
        return status;
      }
      if (next === undefined || codeOf(next) !== userCode) return status;
      open = next;
      // Where the store has kept nothing, this caller still knows.
      const heard = await hear(admitted, open);
      if ("ending" in heard) ending = heard.ending;
    }
  };

  /**
   * What a caller is answered. Where the run shows a code, that is after what is to
   * be heard of it, and with the moment from which there may be more.
   */
  const answer = async (
    first: AdmittedOAuth,
    found: RunStatus,
  ): Promise<Response> => {
    let { admitted, status } = await settled(first, found);
    while (status.status === "awaiting") {
      const heard = await hear(admitted, status);
      if ("at" in heard) {
        const wakeAt = Math.min(heard.at, status.wakeAt ?? heard.at);
        status = { ...status, wakeAt };
        break;
      }
      const { requestId } = status.request;
      status = await tell(admitted, status, heard.ending);
      if (waitsFor(status, requestId)) break;
      if (status.status === "success") {
        // The approval may have been told long after it was given.
        ({ admitted, status } = await settled(admitted, status));
      }
    }
    return json(admitted.run.id, status);
  };

  const state = async (admitted: AdmittedOAuth): Promise<Response> =>
    answer(admitted, await goOn(admitted));

  const answered = async (
    admitted: AdmittedOAuth,
    request: Request,
  ): Promise<Response> => {
    const body = answerSchema.parse(await boundedJson(request, 4096));
    const choice = await chosen(admitted, body);
    if (choice instanceof Response) return state(admitted);
    const { open, action } = choice;
    // That they have approved is the provider's to say.
    if (action.outcome === "approved") return answer(admitted, open);
    const ending: Ending = { outcome: action.outcome };
    // Kept first, so that nothing a poll brings from now on counts.
    const vault = vaultOf(admitted);
    const name = requestOf(codeOf(open));
    const known = (await vault.get(name)) as Known | undefined;
    if (known !== undefined) {
      const { out: _, ...before } = known;
      await vault.put(name, {
        ...before,
        ending,
        request: open.request.requestId,
      } satisfies Known);
    }
    return json(admitted.run.id, await tell(admitted, open, ending));
  };

  const begin = async (
    actor: ActorContext,
    request: Request,
  ): Promise<Response> => {
    const begun = await beginFor(actor, request);
    return begun instanceof Response
      ? begun
      : answer(begun.admitted, begun.status);
  };

  return {
    http: (request) =>
      http(request, {
        begin,
        state,
        answered,
        // The person is sent nowhere: they open the address by themselves.
        human: async () => unavailable(404),
        returns: {},
      }),
    wake,
  };
}
