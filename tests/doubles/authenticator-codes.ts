import { totpCode } from "../../src/server/totp.js";

/**
 * A six-digit code is short enough to turn up by chance in a random reference
 * or in a schema's bounds, and a search that finds it there reports a leak
 * that did not happen. So the search looks at everything but those: exactly
 * the references Ceremony mints, UUIDs, SHA-256 digests, and the numeric
 * bounds of a JSON schema. None of them is made from a code.
 */
const NOT_MADE_FROM_A_CODE = [
  /\bb[a-z]+_[0-9a-f]{32}\b/g,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g,
  /\b[0-9a-f]{64}\b/g,
  /"(?:exclusive)?(?:minimum|maximum)":\d+|"(?:min|max)length":\d+/g,
];

/**
 * The skews whose code is in the text, for a code typed in the two minutes
 * before now or the half minute after. The skews, not the codes, so that a
 * failing test prints no protected value.
 */
export function codesFoundIn(
  text: string,
  seed: string,
  now = Date.now(),
): number[] {
  let searched = text.toLowerCase();
  for (const shape of NOT_MADE_FROM_A_CODE)
    searched = searched.replace(shape, "#");
  return [-120_000, -90_000, -60_000, -30_000, 0, 30_000].filter((skew) =>
    searched.includes(totpCode(seed, now + skew)),
  );
}
