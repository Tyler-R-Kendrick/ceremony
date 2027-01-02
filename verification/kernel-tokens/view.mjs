// View for the /statechart skill: draws Refresh.tla with Chart.cfg, one run of one
// person, as what is known of their refresh token.

const GOOD = "The access token is good";
const ENDED = "The access token has ended, the refresh token is good";
const MARKED = "The store says that the refresh token is sent";
const SPENT =
  "The provider has replaced it, and the store does not know with what";
const KEPT = "The new refresh token is stored";
const UNKNOWN = "The refresh token is sent, and nobody knows what came of it";
const ASKED = "The person is asked again";

const place = (v) => Object.values(v.rt)[0];
const access = (v) => Object.values(v.at)[0];
const caller = (v) => Object.values(v.pc)[0];
const mine = (v) => Object.values(v.me)[0];
/** Tokens are numbered from 1, and so is what TLC prints of them. */
const sent = (v, token) => v.sent[token].n !== 0;

export const state = (v) => {
  const token = place(v);
  if (token === 0) return ASKED;
  const at = caller(v);
  // What a refresh got is in its place by then.
  if (at === "storeA" && mine(v).said !== "refreshed") return KEPT;
  if (access(v) === "good") return GOOD;
  if (at === "keepR") return SPENT;
  if (at === "keepA") return KEPT;
  if (!sent(v, token)) return ENDED;
  return at === "renew" || at === "send" ? MARKED : UNKNOWN;
};

export const step = (action, from, to) => {
  switch (action) {
    case "Marks":
      return "the run writes down that it sends it";
    case "Sends":
      return Object.values(to.pc)[0] === "keepR"
        ? "the provider answers with a new one"
        : "the reply is lost";
    case "KeepsRefresh":
      return "the run stores the new refresh token";
    case "KeepsAccess":
    case "StoresAccess":
      return "the run stores the new access token";
    case "Commits":
      return mine(from).said === "rejected"
        ? "a run finds that it was sent, and drops it"
        : "the run ends";
    case "StoresRefresh":
      return "the person has approved";
    case "Expires":
      return "the access token ends";
    case "Fails":
      return "the caller dies";
    default:
      return action;
  }
};

export const group = (v) => {
  const said = state(v);
  if (said === ASKED) return "you";
  if (said === GOOD) return "connected";
  return said === UNKNOWN || said === SPENT ? "unknown" : "ceremony";
};

export const colors = {
  you: "blue",
  ceremony: "yellow",
  connected: "teal",
  unknown: "pink",
};

export const title = "A refresh token that is good for once";
