/** What a person sees on the way to a provider and back, and nothing else. */
import { createHash, randomUUID } from "node:crypto";
import type { GitHubTarget } from "../../kernel/flows/github-app.js";
import type { InterfaceSpec } from "../../kernel/index.js";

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

const SECRET_STYLE = `:root{color-scheme:light;font:16px/1.5 system-ui,sans-serif;color:#17212d;background:#f4f6f8}body{margin:0}main{box-sizing:border-box;max-width:680px;margin:40px auto;padding:24px;background:#fff}h1{font-size:28px;line-height:1.2;letter-spacing:-.02em}p{max-width:65ch}label{display:block;font-weight:600}input{box-sizing:border-box;display:block;width:100%;margin-block:8px 16px;min-height:44px;border:1px solid #aebdce;border-radius:6px;padding:10px 12px;font:inherit}button{min-height:44px;margin-inline-end:8px;border:1px solid #b8c4d2;border-radius:6px;background:#fff;color:#25364b;padding:10px 16px;font:inherit;font-weight:600;cursor:pointer}button[type=submit]{border-color:#1749c7;background:#1749c7;color:#fff}button:disabled{opacity:.55;cursor:wait}:focus-visible{outline:2px solid #1749c7;outline-offset:3px}[role=status]{color:#a03620}@media(max-width:720px){main{margin:0;padding:24px 20px}}`;

/**
 * Sends what was entered to the route that takes answers, and clears it from the
 * page first. The page stays only while the run asks for the same thing.
 */
const SECRET_SCRIPT = `
const form = document.querySelector("form");
const status = document.querySelector("[role=status]");
const buttons = form.querySelectorAll("button");
const secrets = form.querySelectorAll("input[type=password]");
const { back } = form.dataset;
let { request } = form.dataset;
const send = async (action, fields) => {
  for (const each of secrets) each.value = "";
  for (const each of buttons) each.disabled = true;
  status.textContent = "";
  let say = "The answer may not have arrived. Enter it again.";
  try {
    const response = await fetch(location.pathname.replace(/human$/, "answer"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      body: JSON.stringify({ requestId: request, action, ...(fields ? { fields } : {}) }),
    });
    if (response.ok) {
      const run = await response.json();
      if (run.status !== "awaiting") return location.replace(back);
      request = run.request.requestId;
      say = "The service did not accept that. Check it and enter it again.";
    } else if (response.status === 400) {
      say = "That cannot be used. Check it and enter it again.";
    } else if (response.status === 429) {
      say = "Too many attempts. Wait a minute and enter it again.";
    } else if (response.status === 401 || response.status === 403) {
      say = "This connection cannot go on here. Return to it and begin again.";
    }
  } catch {}
  for (const each of buttons) each.disabled = false;
  status.textContent = say;
  form.querySelector("input[type=password]")?.focus();
};
form.addEventListener("submit", (event) => {
  event.preventDefault();
  send(event.submitter?.value ?? form.querySelector("button[type=submit]").value,
    Object.fromEntries([...form.querySelectorAll("input")].map(({ name, value }) => [name, value])));
});
for (const each of form.querySelectorAll("button[type=button]")) {
  each.addEventListener("click", () => send(each.value));
}
addEventListener("pagehide", () => form.reset());
`;

/**
 * Asks for a secret the person has. The browser itself may not send the form: without
 * the script it would put what was entered in an address.
 */
export function secretPage(input: {
  readonly interface: InterfaceSpec;
  readonly requestId: string;
  /** Whether an action with this outcome sends the fields. */
  enters(outcome: string): boolean;
  readonly returnUrl: string;
}): Response {
  const { title, body, fields = [], actions } = input.interface;
  const inputs = fields.map(
    ({ name, label, kind }) =>
      `<label for="${escape(name)}">${escape(label)}</label><input id="${escape(name)}" name="${escape(name)}" type="${kind === "secret" ? "password" : "text"}" autocomplete="off" autocapitalize="none" spellcheck="false" required>`,
  );
  const buttons = actions.map(
    ({ id, label, outcome }) =>
      `<button type="${input.enters(outcome) ? "submit" : "button"}" value="${escape(id)}">${escape(label)}</button>`,
  );
  const nonce = randomUUID();
  return page(
    title,
    `<style nonce="${nonce}">${SECRET_STYLE}</style><main><h1>${escape(title)}</h1><p>${escape(body)}</p><form method="post" data-request="${escape(input.requestId)}" data-back="${escape(input.returnUrl)}">${inputs.join("")}${buttons.join("")}</form><p role="status"></p><p><a href="${escape(input.returnUrl)}">Return to connection</a></p></main><script nonce="${nonce}">${SECRET_SCRIPT}</script>`,
    `style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; `,
  );
}
