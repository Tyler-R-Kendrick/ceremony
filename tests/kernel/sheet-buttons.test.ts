/**
 * A label fits inside its button's borders, not only inside its padding: the
 * example page draws a border of one pixel on each side of every button.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { githubApp } from "../../src/kernel/flows/github-app.js";
import { measure, sheetLayout } from "../../src/kernel/interface/sheet.js";

test("a label that fits a button's padding but not its borders has a second line", () => {
  const spec = githubApp.operators.registerApp.interface;
  assert.ok(spec);
  const layout = sheetLayout(spec, { longest: { target: 39 } });
  // At this width the longest label takes 346.79 pixels in DejaVu Sans Mono,
  // and its button has 346 between its borders and 348 without them.
  const { boxes } = measure(layout, {
    width: 412,
    scale: 1.5,
    advance: 0.6020703125,
    "length:target": 39,
  });
  assert.equal(boxes["action:cannot"]?.width, 380);
  assert.equal(boxes["action:cannot"]?.height, 2 * 36 + 20);
  assert.equal(boxes["action:cancel"]?.height, 36 + 20);
});
