import { readFileSync } from "node:fs";
import ts from "typescript";

/**
 * The line range of one shard of a source file, as Stryker's `--mutate` takes
 * it: `src/core/schema.ts:1-128`.
 *
 * Stryker drops a mutant that is not wholly inside the range it is given, and
 * says nothing. A cut through a statement would therefore lose the mutants
 * that span it from every shard. So a file is only cut between two top-level
 * statements, and the shards together cover every line exactly once.
 */
export function shardRange(
  file: string,
  index: number,
  count: number,
  text = readFileSync(file, "utf8"),
): string {
  if (
    !Number.isInteger(index) ||
    !Number.isInteger(count) ||
    index < 1 ||
    index > count
  )
    throw new Error(`Shard ${index}/${count} does not exist`);
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const lineOf = (position: number) =>
    source.getLineAndCharacterOfPosition(position).line + 1;
  const lines = lineOf(source.end);
  /** Lines after which the file may be cut. */
  const cuts = source.statements.flatMap((statement, at) => {
    const next = source.statements[at + 1];
    const end = lineOf(statement.end);
    return next && lineOf(next.getStart()) > end ? [end] : [];
  });
  const cutNear = (line: number) =>
    cuts.reduce(
      (best, cut) =>
        Math.abs(cut - line) < Math.abs(best - line) ? cut : best,
      cuts[0] ?? 0,
    );
  const boundary = (shard: number) =>
    shard === 0
      ? 0
      : shard === count
        ? lines
        : cutNear((lines * shard) / count);
  const from = boundary(index - 1) + 1;
  const to = boundary(index);
  if (from > to)
    throw new Error(`${file} cannot be cut into ${count} shards of statements`);
  return `${file}:${from}-${to}`;
}

/** Replace `--mutate <file> --shard <i>/<n>` with the shard's line range. */
export function withShard(args: readonly string[]): string[] {
  const at = args.indexOf("--shard");
  if (at < 0) return [...args];
  const rest = args.filter(
    (_, position) => position !== at && position !== at + 1,
  );
  const [, index, count] = /^(\d+)\/(\d+)$/.exec(args[at + 1] ?? "") ?? [];
  const mutate = rest.indexOf("--mutate") + 1;
  const file = mutate > 0 ? rest[mutate] : undefined;
  if (!index || !count || !file)
    throw new Error("--shard takes <i>/<n> and needs --mutate <file>");
  rest[mutate] = shardRange(file, Number(index), Number(count));
  return rest;
}
