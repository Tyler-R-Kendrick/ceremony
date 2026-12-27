/** What a call to a provider has in common, whoever the provider is. */

/**
 * How long one step may take, from its call to its result. A caller's lease is
 * a minute, and what the step made has still to be kept in it.
 */
export const CALL_MS = 15_000;

/** Whether `error` came before there was a connection to send anything on. */
export function neverSent(error: unknown): boolean {
  const cause = (error as { readonly cause?: unknown } | undefined)?.cause;
  // One failure for each address that was tried, when there were several.
  const failures: readonly unknown[] =
    cause instanceof AggregateError ? cause.errors : [cause];
  return (
    failures.length > 0 &&
    failures.every((failure) => {
      const { code, syscall } = (failure ?? {}) as {
        readonly code?: unknown;
        readonly syscall?: unknown;
      };
      return (
        syscall === "connect" ||
        syscall === "getaddrinfo" ||
        code === "UND_ERR_CONNECT_TIMEOUT"
      );
    })
  );
}

/**
 * What `work` comes to, or `late` once `ms` have passed. The signal is aborted
 * then. A fetch that makes a request of its own from the one it is given can lose
 * the signal to the garbage collector, so nobody waits for `work` to give up.
 */
export async function within<T, L>(
  ms: number,
  late: L,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | L> {
  const limit = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const over = new Promise<L>((resolve) => {
    timer = setTimeout(() => {
      limit.abort();
      resolve(late);
    }, ms);
  });
  try {
    return await Promise.race([work(limit.signal), over]);
  } catch (error) {
    if (limit.signal.aborted) return late;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
