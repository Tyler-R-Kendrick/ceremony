/**
 * The application of `examples/web` on the production host, for a real browser,
 * with the GitHub connection on the kernel and a GitHub the browser can go to.
 *
 * Run as a program, it prints the address of the application on its first line.
 * The host is `open` of `host.ts`: `hostedHttp` answers every `/api/` request
 * and Vite serves the page, as in development. What is added is:
 *
 * - Whoever opens the page is signed in, each browser as a person of its own.
 * - A web site stands in for github.com, at another port. In what the host says,
 *   the address of github.com is replaced by the address of that site, in the
 *   form of the manifest, in the policy of its page and in redirects. Nothing
 *   else is changed.
 * - `POST /__world` does what the page cannot: see `World`.
 *
 * The person names the account. Every account may be named but `REFUSED`.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { alice, GitHub, open, type Manifest } from "./host.js";

/** The one account the host does not let anybody name. */
export const REFUSED = "not-allowed";

export type World =
  /** That much time passes for the host. */
  | { readonly later: number }
  /** GitHub asks for this many seconds of rest at the next trade of a code. */
  | { readonly rest: number }
  /** What the person has made at GitHub is gone. */
  | { readonly gone: "apps" | "installations" }
  /** Somebody else is signed in to this browser. */
  | { readonly person: "another" };

const GITHUB = "https://github.com";
const PERSON = "person";

const escape = (text: string): string =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

const bodyOf = async (request: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
};

const personOf = (cookie: string | null | undefined): string | undefined =>
  new RegExp(`(?:^|; )${PERSON}=([0-9a-f-]{36})`).exec(cookie ?? "")?.[1];

const signIn = (): string => `${PERSON}=${randomUUID()}; Path=/; HttpOnly`;

const listening = async (
  answer: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
  port = 0,
) => {
  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      console.error(error);
      response.statusCode = 500;
      response.end();
    });
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const { port: taken } = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${taken}` };
};

/**
 * What a person sees at GitHub: a page to confirm an app, and one to install it.
 * GitHub makes a personal app for whoever is signed in there. That is the account
 * the host asked about last, or somebody else if the person says so.
 */
const site = (github: GitHub) =>
  listening(async (request, response) => {
    const url = new URL(request.url ?? "/", GITHUB);
    const posted = new URLSearchParams((await bodyOf(request)).toString());
    const named =
      github.calls
        .findLast((call) => /^GET \/users\/[^/]+$/.test(call))
        ?.slice("GET /users/".length) ?? "someone";
    const who = posted.get("as");
    const show = (title: string, buttons: Record<string, string>): void => {
      const kept = [...posted]
        .map(
          ([name, value]) =>
            `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`,
        )
        .join("");
      const each = Object.entries(buttons).map(
        ([value, label]) =>
          `<button name="as" value="${escape(value)}" style="min-height:44px">${escape(label)}</button>`,
      );
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(
        `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>${title}</title><main data-github><h1>${title}</h1><form method="post">${kept}${each.join(" ")}</form></main></html>`,
      );
    };
    const goTo = (location: string): void => {
      response.writeHead(303, { location });
      response.end();
    };
    if (url.pathname.endsWith("/settings/apps/new")) {
      if (who === null) {
        return show("Register a GitHub App", {
          [named]: "Create GitHub App",
          "somebody-else": "Create GitHub App as somebody else",
        });
      }
      const manifest = JSON.parse(posted.get("manifest") ?? "") as Manifest;
      const state = url.searchParams.get("state") ?? "";
      return goTo(github.confirm({ action: url, state, manifest }, who));
    }
    const [, slug] =
      /^\/apps\/([^/]+)\/installations\/new$/.exec(url.pathname) ?? [];
    const app = github.apps.find((one) => one.slug === slug);
    if (app === undefined) {
      response.writeHead(404, { "content-type": "text/html" });
      response.end(
        `<!doctype html><html lang="en"><title>Not found</title><main data-github><h1>This is not the web page you are looking for</h1></main></html>`,
      );
      return;
    }
    if (who === null) {
      return show("Install the app", {
        install: "Install",
        request: "Request installation",
      });
    }
    goTo(github.install(url.href, { action: who, account: app.owner }));
  });

export async function startPageHost(port = 0) {
  const github = new GitHub();
  const web = await site(github);
  const atSite = (text: string): string => text.replaceAll(GITHUB, web.origin);
  const cleanups: (() => unknown)[] = [];

  const page = await listening(async (request, response) => {
    const { method = "GET", url: address = "/" } = request;
    if (method === "POST" && address === "/__world") {
      const world = JSON.parse((await bodyOf(request)).toString()) as World;
      if ("later" in world) host.later(world.later);
      if ("rest" in world) {
        github.instead.push({
          path: /\/conversions$/,
          say: () =>
            new Response(null, {
              status: 429,
              headers: { "retry-after": String(world.rest) },
            }),
        });
      }
      if ("gone" in world) {
        github.installations.length = 0;
        if (world.gone === "apps") github.apps.length = 0;
      }
      if ("person" in world) response.setHeader("set-cookie", signIn());
      response.writeHead(204);
      response.end();
      return;
    }
    if (!address.startsWith("/api/")) {
      // Only the page itself. When WebKit looks for a newer /sw.js it sends no
      // cookie, and yet keeps the one it is given: the person would be somebody
      // else from then on.
      if (
        new URL(address, page.origin).pathname === "/" &&
        personOf(request.headers.cookie) === undefined
      ) {
        response.setHeader("set-cookie", signIn());
      }
      vite.middlewares(request, response, () => {
        response.statusCode = 404;
        response.end();
      });
      return;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (value !== undefined) headers.set(name, String(value));
    }
    const body = await bodyOf(request);
    const answer = await host.http(
      new Request(`${page.origin}${address}`, {
        method,
        headers,
        ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
      }),
    );
    response.statusCode = answer.status;
    answer.headers.forEach((value, name) => {
      response.setHeader(name, atSite(value));
    });
    // The host's own clock, which `later` moves.
    response.setHeader("date", new Date(Date.now()).toUTCString());
    response.end(atSite(await answer.text()));
  }, port);

  const vite = await createViteServer({
    configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)),
    root: fileURLToPath(new URL("../../examples/web", import.meta.url)),
    server: { middlewareMode: true, hmr: { server: page.server }, watch: null },
    // Bundled anew for each host, apart from the cache of `npm run dev`. With a
    // cache from before a dependency was added, Vite bundles again while the
    // first page is open and that page loses what it had loaded.
    cacheDir: ".vite/page-host",
    optimizeDeps: { force: true },
    appType: "spa",
    logLevel: "error",
  });

  const host = open(
    { after: (work: () => unknown) => cleanups.push(work) } as never,
    {
      origin: page.origin,
      returnPath: "/",
      expectedAccount: undefined,
      allowTarget: async (_actor: unknown, login: string) => login !== REFUSED,
      identity: {
        authenticate: async (request: Request) => {
          const person = personOf(request.headers.get("cookie"));
          return person === undefined
            ? null
            : { ...alice, subjectId: person, sessionId: `${person}-session` };
        },
      },
    } as unknown as Parameters<typeof open>[1],
    github,
  );

  return {
    origin: page.origin,
    github: web.origin,
    /** How many apps were made in all, and how many tokens minted. */
    made: () => ({
      apps: github.conversions,
      connections: github.minted.length,
    }),
    async close() {
      for (const { server } of [page, web]) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      await vite.close();
      for (const work of cleanups) await work();
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { origin } = await startPageHost(Number(process.env.PORT ?? 0));
  console.log(origin);
}
