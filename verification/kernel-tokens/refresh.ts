/** Two requests of one person who has a refresh token meet, as in RefreshMeets.tla. */
import assert from "node:assert/strict";
import { oauthAuthorizationCode } from "../../src/kernel/flows/catalog.js";
import { digest } from "../../src/server/kernel/runs.js";
import { TENANT } from "../../tests/kernel-bind/host.js";
import {
  assertSame,
  endsOf,
  ISSUER,
  Issuer,
  vaultId,
  type Change,
  type Meeting,
  stateOf,
} from "./meets.js";
import { world } from "./people.js";

/** What is in the store of the refresh tokens, and what the provider takes. */
export async function endOf(
  { host }: ReturnType<typeof world>,
  issuer: Issuer,
  places: number,
) {
  const { given, live, reused } = issuer;
  const vaults = await host.store.transaction((tx) =>
    tx.list<{ value: unknown }>(TENANT, "kernel-vault", 1000),
  );
  const valueOf = (id: string) =>
    vaults.find((one) => one.id === id)?.value.value;
  // A place keeps each beside the access it is good for.
  const values = vaults.map(
    ({ value }) => (value.value as { value?: unknown } | null)?.value,
  );
  const has = values
    .filter((value) => given.includes(value as string))
    .map((value) => given.indexOf(value as string) + 1);
  while (has.length < places) has.push(0);
  const good = values.filter(
    (value) =>
      Date.parse((value as { expiresAt?: string } | null)?.expiresAt ?? "") >
      Date.now() + 60_000,
  );
  const tokens = given.map((token, index) => {
    const vault = JSON.stringify([
      oauthAuthorizationCode.id,
      "refreshToken",
      ISSUER,
      digest(token),
    ]);
    const sent = valueOf(vaultId(vault, "sent"));
    const ended = valueOf(vaultId(vault, "ended")) as
      { sent: string; next?: string } | undefined;
    const said =
      sent === undefined
        ? ""
        : ended?.sent === sent
          ? ` ended ${given.indexOf(ended?.next ?? "") + 1}`
          : " sent";
    return `${index + 1}${said}${live.has(token) ? " live" : ""}; `;
  });
  // Of one place: whether that is the last one that was given.
  const last = JSON.stringify(issuer.access.at(-1));
  const isLast =
    places > 1 || good.every((value) => JSON.stringify(value).includes(last));
  return `has ${has.sort().join(" and ")}, ${good.length} good${isLast ? "" : ", not the last"}: ${tokens.join("")}${reused.length > 0 ? "reused" : ""}`;
}
/** What a caller says of how the token ended that it has sent. */
export const isEnded = ({ key, value }: Change) =>
  key.kind === "kernel-vault" &&
  "sent" in Object((value as { value?: unknown } | undefined)?.value);
/** An access token comes into the place of the person. */
const isAccess = ({ key, value }: Change) =>
  key.kind === "kernel-vault" &&
  typeof (value as { value?: { value?: { expiresAt?: unknown } } } | undefined)
    ?.value?.value?.expiresAt === "string";
/** A caller says that it is the only one there, as `alone` does (runs.ts). */
const isLock = ({ key, value }: Change) =>
  key.kind === "kernel-vault" &&
  Object.keys(
    Object((value as { value?: unknown } | undefined)?.value),
  ).join() === "runId,id";
export const isMark = ({ key, value }: Change) =>
  key.kind === "kernel-vault" &&
  /^\d{4}-.*Z /.test(String((value as { value?: unknown } | undefined)?.value));

/** Two sessions of a person whose access token has ended, in `second` what is next. */
const opened = (what: "refreshes" | "approves" | "elsewhere") => async () => {
  const again = what === "approves";
  const isElsewhere = what === "elsewhere";
  // Both places are given the one token there is.
  const issuer = new Issuer(again || isElsewhere);
  const there = world(issuer, (c) =>
    isEnded(c)
      ? "ends"
      : isAccess(c)
        ? "access"
        : isLock(c)
          ? "locks"
          : undefined,
  );
  const { host, as, close } = there;
  const first = as("first");
  const second = as("second", isElsewhere ? "crm-too" : "crm");
  const answers = async () => {
    const state = await stateOf(await second.begin());
    assert.equal(state.status, "awaiting");
    return second.approval(state);
  };
  // The one for later is asked for while there is nothing yet.
  const back = again ? await answers() : undefined;
  // Shorter than a person has for an approval.
  issuer.expiresIn = 300;
  for (const one of isElsewhere ? [first, second] : [first]) {
    await (
      await one.approval(await stateOf(await one.begin()))
    )();
    assert.equal((await stateOf(await one.begin())).status, "success");
  }
  host.later(300_000);
  return {
    requests: [first.begin, back ?? second.begin],
    later: host.later,
    end: () => endOf(there, issuer, isElsewhere ? 2 : 1),
    close,
  } satisfies Meeting;
};

type Ends = ReadonlyMap<string, string>;
/**
 * The ends that two requests come to in these orders are those that TLC prints for the
 * config. With `hows`, only those that go wrong in one of these ways have to be reached:
 * a file that takes long leaves the others to another one. An end that the model does not
 * have is a difference in each.
 */
export async function assertEnds(
  config: string,
  what: Parameters<typeof opened>[0],
  orders: readonly ((open: () => Promise<Meeting>) => Promise<Ends>)[],
  hows: readonly ("none" | "dies" | "stalls")[] = ["none", "dies", "stalls"],
): Promise<void> {
  const ends = new Map<string, string>();
  for (const order of orders) {
    for (const [end, turns] of await order(opened(what))) ends.set(end, turns);
  }
  const model = await endsOf("RefreshMeets", config);
  const isAsked = (end: string) => hows.some((how) => end.startsWith(how));
  for (const end of ends.keys())
    if (!isAsked(end) && model.has(end)) ends.delete(end);
  assertSame(new Set([...model].filter(isAsked)), ends);
}
