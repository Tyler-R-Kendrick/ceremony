import test from "node:test";
import {
  goesFrom,
  goesOn,
  heldUpAt,
  meetings,
  meetingsBehind,
} from "./meets.js";
import { assertEnds } from "./refresh.js";

test("MeetsApproval: two requests leave what they leave in the model, where nobody dies", () =>
  assertEnds(
    "MeetsApproval",
    "approves",
    [
      (open) => meetings(open, ["none", "stalls"]),
      (open) => meetingsBehind(open, goesOn),
      (open) => meetingsBehind(open, heldUpAt("asks")),
      (open) => meetingsBehind(open, goesFrom("access", "ends", "stalls")),
      // The provider has answered the approval before the refresh begins.
      (open) =>
        meetingsBehind(open, goesFrom("access", "ends", "stalls"), "answered"),
      (open) =>
        meetingsBehind(open, goesFrom("access", "ends", "none"), "answered"),
    ],
    ["none", "stalls"],
  ));
