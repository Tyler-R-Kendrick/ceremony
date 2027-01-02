/**
 * Which interface or ending may come after which on the page.
 *
 * `flows.json` says it for every flow, and is generated from the kernel: this
 * file only reads it. `properties.ts` asks `mayCome` about each two states that
 * an exploration sees one after the other.
 */

/** What the kernel says of one flow. An interface has the name of its step. */
export interface FlowModel {
  readonly ceremony: string;
  readonly interfaces: readonly string[];
  /** For each interface that shows values, the facts and their longest value. */
  readonly shows: Readonly<
    Record<string, Readonly<Record<string, number>> | undefined>
  >;
  /** "success", the reason of a declared ending, or the kind of any other. */
  readonly endings: readonly string[];
  /** The interfaces and endings a run may come to before any other. */
  readonly first: readonly string[];
  /** For each interface, the interfaces and endings that may come right after. */
  readonly follows: Readonly<Record<string, readonly string[] | undefined>>;
}

export type FlowModels = Readonly<Record<string, FlowModel | undefined>>;

/** What the page says of itself at one moment. */
export interface Seen {
  /** The name of the flow, as `flows.json` has it. */
  readonly flow: string;
  /** Which run of that flow this is. No two runs share a name. */
  readonly run: string;
  /** The request that is open, or "". */
  readonly request: string;
  /** The interface on the page, or "". */
  readonly operator: string;
  /** The ending on the page, or "". */
  readonly ending: string;
}

/** Whether the page has come to an interface or an ending, and not to both. */
export const settled = ({ operator, ending }: Seen): boolean =>
  (operator === "") !== (ending === "");

/** Whether the flow has what the page shows, wherever in a run that is. */
export function isOfFlow(models: FlowModels, seen: Seen): boolean {
  const model = models[seen.flow];
  if (model === undefined || seen.run === "") return false;
  return seen.operator === ""
    ? seen.request === "" && model.endings.includes(seen.ending)
    : seen.request !== "" && model.interfaces.includes(seen.operator);
}

/**
 * Whether the kernel lets `after` come right after `before`. Both are settled.
 * A page that goes on with another flow may find that flow's run anywhere.
 */
export function mayCome(
  models: FlowModels,
  before: Seen,
  after: Seen,
): boolean {
  if (!isOfFlow(models, after)) return false;
  if (before.flow !== after.flow) return true;
  const model = models[after.flow] as FlowModel;
  const came = after.operator || after.ending;
  if (before.run !== after.run) return model.first.includes(came);
  // A run that has ended stays as it is.
  if (before.operator === "") return after.ending === before.ending;
  if (before.request === after.request) {
    return after.operator === before.operator;
  }
  return model.follows[before.operator]?.includes(came) ?? false;
}
