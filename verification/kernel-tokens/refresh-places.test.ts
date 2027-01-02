import test from "node:test";
import { meetings } from "./meets.js";
import { assertEnds } from "./refresh.js";

test("MeetsPlaces: two requests leave what they leave in the model, where nobody dies", () =>
  assertEnds(
    "MeetsPlaces",
    "elsewhere",
    [(open) => meetings(open, ["none", "stalls", "lags"])],
    ["none", "stalls"],
  ));
