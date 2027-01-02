import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { mintReference } from "../src/core/browser-session-contracts.js";
import { totpCode } from "../src/server/totp.js";
import { codesFoundIn } from "./doubles/authenticator-codes.js";

/** Synthetic enrolment secret. */
const SEED = "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U";
const now = Date.UTC(2026, 0, 1);
const code = totpCode(SEED, now);

/** The same value with the code written over the digits from `at`. */
const holding = (value: string, at: number) =>
  value.slice(0, at) + code + value.slice(at + code.length);

describe("CODE-SEARCH: a leaked code is found, and a chance match is not one", () => {
  test("digits a random reference or a schema bound happens to hold are no leak", () => {
    for (const chance of [
      `{"runRef":"${holding(mintReference("brun"), 12)}"}`,
      `{"evidenceRef":"${holding(mintReference("bevd"), 5)}"}`,
      `{"commandId":"${holding(randomUUID(), 1)}"}`,
      `{"digest":"${holding("a".repeat(64), 30)}"}`,
      `{"type":"integer","minimum":0,"maximum":${code}}`,
      `{"type":"string","maxLength":${code}}`,
    ]) {
      assert.ok(chance.includes(code), "the case holds the code");
      assert.deepEqual(codesFoundIn(chance, SEED, now), []);
    }
  });

  test("a code anywhere else is found, whatever it stands next to", () => {
    const reference = mintReference("brun");
    for (const leak of [
      code,
      `{"value":"${code}"}`,
      `{"value":${code}}`,
      `{"message":"typed${code}into the page"}`,
      `{"at":"9${code}9"}`,
      `{"url":"/verify?otp=${code}&run=${reference}"}`,
      `{"runRef":"${reference}${code}"}`,
      `{"runRef":"${reference}","code":"${code}"}`,
      `{"maximum":"${code}"}`,
      `{"attempt":"${code}-${randomUUID()}"}`,
    ])
      assert.deepEqual(codesFoundIn(leak, SEED, now), [0], leak);
  });

  test("a code from the two minutes before is found too", () => {
    for (const skew of [-120_000, -90_000, -60_000, -30_000, 30_000])
      assert.deepEqual(
        codesFoundIn(`code ${totpCode(SEED, now + skew)}`, SEED, now),
        [skew],
      );
  });
});
