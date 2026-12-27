"use client";
/**
 * The GitHub connection of a host that has it on the kernel: whatever its run is
 * at, in words or as the interface it asks for.
 */
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { GitHubTarget } from "../kernel/flows/github-app.js";
import {
  createKernelRun,
  type KernelRunOptions,
  type KernelRunStatus,
} from "./kernel-run.js";
import { KernelStep } from "./kernel-step.js";

export interface KernelConnectionProps extends Pick<
  KernelRunOptions,
  "path" | "runId" | "onRun"
> {
  /** Signs the person in, where the host says that nobody is. */
  onSignIn?(): void;
}

type Failure = Extract<
  KernelRunStatus,
  { readonly status: "failed" }
>["failure"];

const ENDINGS: Readonly<Record<string, string>> = {
  declined: "You chose not to go on, so nothing was connected.",
  "wrong-owner":
    "The app was created under another GitHub account than the one you named, so it cannot be used. Sign in to GitHub as the account you name, and start again.",
  "awaiting-approval":
    "An owner of the organization has to approve the installation first. Once they have, start again.",
};

/** Why a run did not come to a connection, for the person who made it. */
function ending(failure: Failure): string {
  switch (failure.kind) {
    case "terminal":
      return (
        ENDINGS[failure.reason] ??
        "The connection ended before it was complete."
      );
    case "unreachable":
      return failure.blocked.some(({ operator }) => operator === "registerApp")
        ? "You cannot create an app for this account, and without one there is no connection. Ask an owner of the account, or start again and name another one."
        : "Every way to make this connection has been tried, and none is left.";
    case "unobservable":
      return "GitHub could not be asked how far the connection is, so it did not go on.";
    case "unstable":
      return "What the connection needs at GitHub was gone again each time it was made.";
  }
}

/** What a person may find at GitHub that nothing uses. */
const LEFT_BEHIND =
  "An app that this connection does not use may be left at GitHub. You can delete it there, in the developer settings of the account.";

const timeOf = (at: number): string =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** The words a shown value is drawn with. */
const wordsOf = (value: unknown): string =>
  typeof value === "string" ? value : ((value as GitHubTarget).login ?? "");

export function KernelConnection(props: KernelConnectionProps) {
  const latest = useRef(props);
  latest.current = props;
  const [run] = useState(() =>
    createKernelRun({
      path: props.path,
      runId: props.runId,
      onRun: (runId) => latest.current.onRun?.(runId),
    }),
  );
  const view = useSyncExternalStore(run.subscribe, run.getState, run.getState);
  const root = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLDivElement>(null);
  /** The person has pressed something here, and it may be gone since. */
  const acted = useRef(false);

  useEffect(() => {
    run.start();
    // A page that is kept while the person is at GitHub comes back as it was,
    // and what it shows is over by then.
    const away = (event: PageTransitionEvent): void => {
      if (event.persisted) run.stop();
    };
    const back = (event: PageTransitionEvent): void => {
      if (event.persisted) run.start();
    };
    addEventListener("pagehide", away);
    addEventListener("pageshow", back);
    return () => {
      removeEventListener("pagehide", away);
      removeEventListener("pageshow", back);
      run.stop();
    };
  }, [run]);

  const lostFocus = (): boolean => {
    if (!acted.current) return false;
    const { activeElement } = document;
    return (
      activeElement === null ||
      activeElement === document.body ||
      (root.current?.contains(activeElement) ?? false)
    );
  };

  const { status, alert, offers } = view;
  useEffect(() => {
    if (status?.status !== "awaiting" && lostFocus()) words.current?.focus();
  }, [status, offers]);

  let says: ReactNode = null;
  switch (status?.status) {
    case undefined:
      if (alert === undefined) says = <p>Loading the connection…</p>;
      break;
    case "success":
      says = <p>GitHub is connected.</p>;
      break;
    case "failed":
      says = <p>{ending(status.failure)}</p>;
      break;
    case "waiting":
      says = (
        <p>
          GitHub asked for a rest. The connection goes on by itself at{" "}
          {timeOf(view.goesOnAt ?? 0)}.
        </p>
      );
      break;
    case "busy":
      says = <p>Something else is at work on this connection. One moment…</p>;
      break;
  }
  const over = status?.status === "success" || status?.status === "failed";
  const label =
    status?.status === "failed" || offers === "start again"
      ? "Start again"
      : offers === "try again"
        ? "Try again"
        : undefined;

  return (
    <div
      ref={root}
      data-kernel-run={view.runId ?? ""}
      data-status={status?.status}
    >
      <div ref={words} tabIndex={-1} data-kernel-words="">
        {alert !== undefined && <p role="alert">{alert}</p>}
        <div role="status">
          {says}
          {over && status.leftBehind.length > 0 && <p>{LEFT_BEHIND}</p>}
        </div>
        {label && (
          <button
            type="button"
            className="primary"
            onClick={() => {
              acted.current = true;
              run.again();
            }}
          >
            {label}
          </button>
        )}
        {offers === "sign in" && props.onSignIn && (
          <button type="button" className="primary" onClick={props.onSignIn}>
            Sign in
          </button>
        )}
      </div>
      {status?.status === "awaiting" && (
        <KernelStep
          key={status.request.requestId}
          requestId={status.request.requestId}
          interface={status.request.interface}
          shown={Object.fromEntries(
            Object.entries(status.request.shows).map(([name, value]) => {
              const text = wordsOf(value);
              const longest = status.request.longest?.[name] ?? text.length;
              return [name, { text, longest }];
            }),
          )}
          agentAnswers={status.request.agentAnswers}
          takeFocus={lostFocus()}
          onAnswer={({ action, fields }) => {
            acted.current = true;
            return run.answer(action, fields);
          }}
        />
      )}
    </div>
  );
}
