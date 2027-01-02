import test from "node:test";
import { diesAt, goesFrom, meetings, meetingsBehind } from "./meets.js";
import { assertEnds } from "./refresh.js";

test("MeetsApproval: two requests leave what they leave in the model, where the first one dies", () =>
  assertEnds(
    "MeetsApproval",
    "approves",
    [
      (open) => meetings(open, ["leaves", "dies"]),
      (open) => meetingsBehind(open, diesAt("access")),
      (open) => meetingsBehind(open, diesAt("ends", true)),
      // The provider has answered the approval before the refresh begins.
      (open) =>
        meetingsBehind(
          open,
          goesFrom("access", "access", "leaves"),
          "answered",
        ),
      (open) =>
        meetingsBehind(open, goesFrom("access", "ends", "leaves"), "answered"),
    ],
    ["dies"],
  ));
