/**
 * Write `flows.json`: for every flow, what its page may show and in which
 * order. It is generated from the kernel and never edited by hand.
 *
 *   node --import tsx examples/kernel/generate.ts
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { format } from "prettier";
import type { Compiled } from "../../src/kernel/ceremony.js";
import {
  check,
  derive,
  freshMind,
  kernelController,
  mindKey,
  type Ceremony,
  type Command,
  type Mind,
} from "../../src/kernel/index.js";
import { flows } from "./flows.js";
import type { FlowModel } from "./transitions.js";

/**
 * How far the model checker plays each flow. With two stale beliefs a run ends
 * as "unstable" at its second one, and with three it ends later and gets to what
 * lies behind it. A run of the real flow is allowed eight or more. More faults
 * than these find no transition that these do not.
 */
const EXPLORED = [
  { staleReports: 2, faultDepth: 3 },
  { staleReports: 3, faultDepth: 4 },
] as const;

/** No interface was on the page before: the run has just begun. */
const NONE = "";

/** One thing the controller may know, and what the page shows then. */
interface Place {
  /** The interface or ending on the page, or null while machine steps go on. */
  readonly shows: string | null;
  /** The places after its next step, and whether that was an operator's step. */
  readonly next: Map<string, { readonly to: Place; readonly acted: boolean }>;
  /** The interfaces that may have been on the page last before this place. */
  readonly last: Set<string>;
}

/** The page has only the reason of a declared ending, or the kind of another. */
function endingOf(command: Command): string | null {
  if (command.kind === "succeed") return "success";
  if (command.kind !== "fail") return null;
  const { failure } = command;
  return failure.kind === "terminal" ? failure.reason : failure.kind;
}

/** Everywhere the controller gets to while the checker plays its environments. */
function placesOf(
  ceremony: Ceremony,
  { staleReports, faultDepth }: (typeof EXPLORED)[number],
): { readonly start: Place; readonly all: Iterable<Place> } {
  const places = new Map<string, Place>();
  const placeOf = (compiled: Compiled, mind: Mind): Place => {
    const key = mindKey(mind);
    let place = places.get(key);
    if (place === undefined) {
      const command = kernelController.decide(compiled, mind);
      const operator =
        command.kind === "act" ? compiled.operators[command.op] : undefined;
      place = {
        shows: endingOf(command) ?? (operator?.human ? operator.id : null),
        next: new Map(),
        last: new Set(),
      };
      places.set(key, place);
    }
    return place;
  };
  const compiled = { ...ceremony.compiled, staleReports };
  const { complete } = check(
    { ...ceremony, compiled },
    {
      invalidations: 2,
      faultDepth,
      controller: {
        ...kernelController,
        absorb: (given, mind, observation) => {
          const after = kernelController.absorb(given, mind, observation);
          const acted = observation.kind === "act";
          placeOf(given, mind).next.set(`${acted} ${mindKey(after)}`, {
            to: placeOf(given, after),
            acted,
          });
          return after;
        },
      },
    },
  );
  if (!complete) throw new Error(`${ceremony.id} is too large to explore`);
  return {
    start: placeOf(compiled, freshMind(compiled)),
    all: places.values(),
  };
}

/**
 * What may come first, under `NONE`, and what may come right after each
 * interface. The interface that was last on the page is carried along from place
 * to place, until nothing new arrives anywhere. It changes where a person has
 * answered. A place that shows something may also be left without anybody seeing
 * it, when a value it needs turns out to be missing.
 */
function follows(ceremony: Ceremony): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const bounds of EXPLORED) {
    const { start, all } = placesOf(ceremony, bounds);
    start.last.add(NONE);
    const changed = new Set([start]);
    for (const place of changed) {
      changed.delete(place);
      for (const { to, acted } of place.next.values()) {
        const last =
          acted && place.shows !== null ? [place.shows] : [...place.last];
        const known = to.last.size;
        for (const id of last) to.last.add(id);
        if (to.last.size > known) changed.add(to);
      }
    }
    for (const { shows, last } of all) {
      if (shows === null) continue;
      for (const id of last) {
        found.set(id, (found.get(id) ?? new Set()).add(shows));
      }
    }
  }
  return found;
}

/** What the page of one flow may show, and in which order. */
export function modelOf(ceremony: Ceremony): FlowModel {
  const interfaces = derive(ceremony, { faultDepth: 3 })
    .components.filter(({ need }) => need !== "unreachable")
    .map(({ operator }) => operator);
  const after = follows(ceremony);
  const shown = new Set([...after.values()].flatMap((ids) => [...ids]));
  const endings = [
    "success",
    ...[...shown]
      .filter((id) => id !== "success" && !interfaces.includes(id))
      .sort(),
  ];
  const order = [...interfaces, ...endings];
  const listed = (from: string): string[] =>
    order.filter((id) => after.get(from)?.has(id));
  return {
    ceremony: ceremony.id,
    interfaces,
    shows: Object.fromEntries(
      interfaces.flatMap((id) => {
        const shows = ceremony.operators[id]?.interface?.shows ?? [];
        const bounds = shows.map((fact) => [
          fact,
          ceremony.facts[fact]?.longest as number,
        ]);
        return shows.length === 0 ? [] : [[id, Object.fromEntries(bounds)]];
      }),
    ),
    endings,
    first: listed(NONE),
    follows: Object.fromEntries(interfaces.map((id) => [id, listed(id)])),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const models = Object.fromEntries(
    Object.entries(flows).map(([name, flow]) => [name, modelOf(flow)]),
  );
  writeFileSync(
    new URL("./flows.json", import.meta.url),
    await format(JSON.stringify(models), { parser: "json" }),
  );
}
