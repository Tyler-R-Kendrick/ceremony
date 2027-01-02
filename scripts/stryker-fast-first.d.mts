export class KillOrder {
  timed(file: string, ms: number): void;
  tried(file: string, killed: boolean): void;
  order(files: readonly string[]): string[];
}

/** The two methods of Stryker's tap runner that the order is built from. */
export function fastFirst<Runner extends object>(
  runner: Runner,
  order?: KillOrder,
): Runner;

export const strykerPlugins: ReadonlyArray<{ kind: string; name: string }>;
