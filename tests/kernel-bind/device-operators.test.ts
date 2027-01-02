/**
 * What device authorization makes of answers a provider should not give, and of
 * ones it may give in more than one way. No answer here was recorded from a
 * provider: each is written from RFC 8628 (3.2 and 3.5) and RFC 9110 (10.2.3).
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as oauth from "oauth4webapi";
import { MAX_RESPONSE_BYTES } from "../../src/server/connectors/auth/response-bound.js";
import {
  deviceOperators,
  pollDevice,
  unanswered,
  type DeviceCalls,
  type DeviceRequest,
} from "../../src/server/kernel/device.js";
import {
  assertReadUnder,
  endlessFetch,
} from "../connectors/doubles/endless-body.js";

const issuer = "https://provider.example";
const redirectUri = "https://ceremony.example/api/v1/kernel/device/";
const DAY_MS = 24 * 60 * 60_000;

/** What the steps are made with, and what they have the host keep. */
function calls(reach: typeof fetch) {
  const kept: DeviceRequest[] = [];
  const made: DeviceCalls = {
    server: {
      issuer,
      metadata: {
        issuer,
        token_endpoint: `${issuer}/token`,
        device_authorization_endpoint: `${issuer}/device`,
      },
      source: "configured",
      discovery: { state: "disabled", issuer },
      refused: [],
      allowLoopbackHttp: false,
    },
    clients: {
      held: async () => ({
        profile: "pre-registered",
        source: "configuration",
        client: { client_id: "client" },
        method: "none",
        redirectUri,
        authentication: () => oauth.None(),
      }),
    },
    redirectUri,
    scopes: [],
    keepRequest: async (request) => {
      kept.push(request);
    },
    fetch: reach,
  };
  return { kept, made };
}

const start = (made: DeviceCalls) =>
  deviceOperators(made).startDevice({
    attempt: 1,
    idempotencyKey: "run-1",
    values: { client: { clientId: "client" } },
  });

const poll = (made: DeviceCalls, interval = 5_000) =>
  pollDevice(made, { deviceCode: "made-up", clientId: "client", interval });

const grant = {
  device_code: "made-up",
  user_code: "WDJB-MJHT",
  verification_uri: `${issuer}/device`,
  expires_in: 1800,
};

test("a request for a code reads an answer that never ends only as far as an answer may go", async () => {
  const seen = { pulled: 0 };
  const { kept, made } = calls(
    endlessFetch(seen, [
      "src/server/kernel/device.ts#startDevice",
      "src/server/kernel/oauth.ts#answered",
    ]),
  );
  assert.deepEqual(await start(made), { outcome: "unavailable" });
  assert.deepEqual(kept, []);
  assertReadUnder(assert, seen, MAX_RESPONSE_BYTES, "startDevice");
});

test("a person is sent to no address on their own machine by a provider that is elsewhere", async () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    const { kept, made } = calls(async () =>
      Response.json({ ...grant, verification_uri: `http://${host}/device` }),
    );
    await assert.rejects(start(made), /cannot be shown/, host);
    assert.deepEqual(kept, [], host);
  }
});

test("a provider is left alone for a day at most, however long it asks for", async () => {
  for (const [seconds, rest] of [
    [3_600, 3_600_000],
    [10 * 24 * 3_600, DAY_MS],
  ] as const) {
    const { made } = calls(async () =>
      Response.json(
        { error: "temporarily_unavailable" },
        { status: 429, headers: { "retry-after": String(seconds) } },
      ),
    );
    assert.deepEqual(await poll(made), {
      outcome: "pending",
      retryAfter: rest,
      interval: 5_000,
    });
  }
});

test("an interval that is written as text is kept to like a number", async () => {
  const { kept, made } = calls(async () =>
    Response.json({ ...grant, interval: "30" }),
  );
  assert.equal((await start(made)).outcome, "started");
  assert.equal(kept[0]?.interval, 30_000);
  const slower = calls(async () =>
    Response.json({ error: "slow_down", interval: "30" }, { status: 400 }),
  );
  assert.deepEqual(await poll(slower.made), {
    outcome: "pending",
    retryAfter: 30_000,
    interval: 30_000,
  });
  for (const interval of ["", "soon", "-5", "99999999"]) {
    const { kept: none, made: wrong } = calls(async () =>
      Response.json({ ...grant, interval }),
    );
    await assert.rejects(start(wrong), Error, interval);
    assert.deepEqual(none, [], interval);
  }
});

test("a poll without an answer doubles the interval up to a minute, and adds five seconds from there", async () => {
  for (const [before, after] of [
    [5_000, 10_000],
    [20_000, 40_000],
    [40_000, 60_000],
    [60_000, 65_000],
    [120_000, 125_000],
  ] as const) {
    const rest = { outcome: "pending", retryAfter: after, interval: after };
    assert.deepEqual(unanswered(before), rest);
    const { made } = calls(async () => {
      throw new TypeError("the connection was reset");
    });
    assert.deepEqual(await poll(made, before), rest);
  }
});

test("a provider that wants less than a second between two polls is asked once a second at most", async () => {
  for (const interval of [0, "0", 0.2]) {
    const { kept, made } = calls(async () =>
      Response.json({ ...grant, interval }),
    );
    assert.equal((await start(made)).outcome, "started");
    assert.equal(kept[0]?.interval, 1_000, `${interval}`);
  }
});
