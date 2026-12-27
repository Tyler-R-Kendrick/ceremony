/** What a person sees on the way to a provider and back, and nothing else. */
import { createHash, randomUUID } from "node:crypto";
import type { GitHubTarget } from "../../kernel/flows/github-app.js";

export const PRIVATE_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
} as const;

const escape = (text: string): string =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

const page = (
  title: string,
  body: string,
  policy: string,
  status = 200,
): Response =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title>${body}</html>`,
    {
      status,
      headers: {
        ...PRIVATE_HEADERS,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; ${policy}frame-ancestors 'none'; base-uri 'none'`,
      },
    },
  );

/** Sends the browser on. */
export const redirect = (location: string): Response =>
  new Response(null, {
    status: 303,
    headers: { ...PRIVATE_HEADERS, location },
  });

/** A return the run did not go on with, and what the person can do then. */
export const attention = (
  service: string,
  text: string,
  returnUrl: string,
  status = 409,
): Response =>
  page(
    `${service} needs attention`,
    `<main><h1>The connection did not go on</h1><p>${escape(text)}</p><a href="${escape(returnUrl)}">Return to connection</a></main>`,
    "form-action 'none'; ",
    status,
  );

/** Hands the person to GitHub to create an app from a prepared manifest. */
export function manifestPage(input: {
  readonly target: GitHubTarget;
  readonly state: string;
  readonly origin: string;
  /** Where GitHub sends the person with the code. */
  readonly redirectUrl: string;
  /** Where GitHub sends the person after every installation of the app. */
  readonly setupUrl: string;
}): Response {
  const { target, state, origin } = input;
  const organization = target.kind === "Organization";
  const action = new URL(
    organization
      ? `/organizations/${encodeURIComponent(target.login)}/settings/apps/new`
      : "/settings/apps/new",
    "https://github.com",
  );
  action.searchParams.set("state", state);
  const name = createHash("sha256").update(state).digest("hex").slice(0, 12);
  const manifest = {
    name: `Ceremony connection ${name}`,
    url: origin,
    redirect_url: input.redirectUrl,
    setup_url: input.setupUrl,
    setup_on_update: true,
    public: false,
    // There is no hook. GitHub checks the address of one even if it is off.
    default_permissions: { contents: "read" },
    default_events: [],
  };
  const login = `<strong>${escape(target.login)}</strong>`;
  const owner = organization
    ? `GitHub creates the app under the organization ${login}.`
    : `GitHub creates the app under the account you are signed in to there. Sign in as ${login} first: an app created under another account cannot be used.`;
  const nonce = randomUUID();
  return page(
    "Continue with GitHub",
    `<main><h1>Continue at GitHub</h1><p>${owner}</p><p>GitHub will ask you to confirm the app and its permissions. If you are not redirected, continue below.</p><form id="handoff" method="post" action="${escape(action.href)}"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest))}"><button>Continue with GitHub</button></form></main><script nonce="${nonce}">document.getElementById('handoff').submit();</script>`,
    `script-src 'nonce-${nonce}'; form-action https://github.com; `,
  );
}
