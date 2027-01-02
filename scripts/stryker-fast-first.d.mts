export class KillOrder {
  timed(file: string, ms: number): void;
  tried(file: string, killed: boolean): void;
  order(files: readonly string[]): string[];
}

export function fileLimit(ms: number, slackMs?: number): number;
export function fileLimit(ms: undefined): undefined;

/** The file a test process leaves its result in, by its process id. */
export function resultOf(pid: number | undefined): string;

/** Built on `runFile`, `dryRun` and `mutantRun` of Stryker's tap runner. */
export function fastFirst<Runner extends object>(
  runner: Runner,
  order?: KillOrder,
  limits?: {
    readonly directory?: string;
    readonly slackMs?: number;
    readonly dryRunMs?: number;
    readonly exitMs?: number;
  },
): Runner;

export const strykerPlugins: ReadonlyArray<{ kind: string; name: string }>;
