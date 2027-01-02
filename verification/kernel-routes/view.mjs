// View for the /statechart skill: draws KernelRoutes.tla with Chart.cfg as a
// person meets the connection to GitHub, one request at a time.

const START = "Nothing begun";
const REGISTER = "You are asked to create a GitHub App";
const CREATED = "Your app is at GitHub, and its code is not traded";
const TRADING = "The code is being traded for the app";
const KEPT = "The app is kept";
const INSTALL = "You are asked to install the app";
const INSTALLED = "The app is installed, and the run does not know";
const DONE = "Connected";
const FAILED = "The run has failed";

/** The run that the session goes on with. */
const last = (v) => v.latest[1];

export const state = (v) => {
  const run = last(v);
  if (run === 0) return START;
  switch (v.j[run]) {
    case "done":
      return DONE;
    case "failed":
      return FAILED;
    case "install":
      return v.inst.length > 0 ? INSTALLED : INSTALL;
    case "code":
    case "rest":
      return v.app[1] === 0 ? CREATED : KEPT;
    case "trading":
      return v.app[1] === 0 ? TRADING : KEPT;
    default:
      return v.made[1] === undefined ? REGISTER : CREATED;
  }
};

const LABELS = {
  Creates: "you begin, and a run is made",
  Looks: "the run looks at what there is",
  LooksInVain: "GitHub is silent",
  TakesAnswer: "you come back, and GitHub confirms it",
  BeginsTrade: "the run goes on with the code",
  Sends: "GitHub answers the trade",
  Keeps: "the app is stored",
  Settles: "the run writes down that it has the app",
};

export const step = (action, from, to) => {
  if (action === "PersonAtGitHub")
    return to.inst.length > from.inst.length
      ? "you install the app at GitHub"
      : "you create the app at GitHub";
  if (action === "Settles" && to.app[1] === 0) return "GitHub is silent";
  return LABELS[action] ?? action;
};

export const group = (v) => {
  const run = last(v);
  if (run === 0) return "you";
  const at = v.j[run];
  if (at === "done") return "connected";
  if (at === "failed") return "failed";
  if (at === "install") return "you";
  return at === "new" || at === "register"
    ? v.made[1] === undefined
      ? "you"
      : "ceremony"
    : "ceremony";
};

export const colors = {
  you: "blue",
  ceremony: "yellow",
  connected: "teal",
  failed: "pink",
};

export const title = "Connect GitHub: the runs behind the routes";
