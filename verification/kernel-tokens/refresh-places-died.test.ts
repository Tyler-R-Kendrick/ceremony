import test from "node:test";
import { diesAt, meetings, meetingsAfter, meetingsBehind } from "./meets.js";
import { assertEnds } from "./refresh.js";

test("MeetsPlaces: two requests leave what they leave in the model, where the first one dies", () =>
  assertEnds(
    "MeetsPlaces",
    "elsewhere",
    [
      (open) => meetings(open, ["leaves", "dies"]),
      (open) => meetingsBehind(open, diesAt("answered")),
      meetingsAfter,
    ],
    ["dies"],
  ));
