/**
 * The private page a person enters their secret on, in a real browser. Every request
 * of the browser is answered by the production host in this process. Where the page
 * sends the person back to, a blank page stands in for the application.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { chromium, type Page } from "playwright";
import {
  Api,
  CANARY,
  collecting,
  type CredentialHost,
  flows,
  type Flow,
  openCredential,
  RUNS_OF,
  says,
  type Secret,
  secretOf,
} from "./credential-host.js";
import { alice, ORIGIN } from "./host.js";

const labels: Record<Flow, Readonly<Record<string, string>>> = {
  "api-key": { key: "API key" },
  "http-basic": { username: "Username", password: "Password" },
};

/** Alice's browser, with nothing in it but what the host says. */
async function browserOf(t: TestContext, host: CredentialHost) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  /** What the browser has asked for, was answered, and wrote to its console. */
  const seen: string[] = [];
  const posted: string[] = [];
  page.on("console", (message) => seen.push(message.text()));
  page.on("pageerror", (error) => seen.push(String(error)));
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    seen.push(url.href);
    assert.equal(url.origin, ORIGIN, "the page asks nobody else");
    if (url.pathname === "/workspace") {
      return route.fulfill({ contentType: "text/html", body: "back" });
    }
    const headers = new Headers(await request.allHeaders());
    for (const name of [...headers.keys()]) {
      if (name.startsWith(":")) headers.delete(name);
    }
    headers.set("cookie", encodeURIComponent(JSON.stringify(alice)));
    const body = request.postData();
    if (body !== null) posted.push(body);
    const response = await host.http(
      new Request(url, {
        method: request.method(),
        headers,
        ...(body === null ? {} : { body }),
      }),
    );
    const text = await response.text();
    seen.push(text);
    return route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: text,
    });
  });
  return { page, seen, posted };
}

const isBack = (page: Page, runId: string) =>
  page.waitForURL(
    (url) =>
      url.pathname === "/workspace" &&
      [...url.searchParams.values()].includes(runId),
    { timeout: 10_000 },
  );

for (const flow of flows) {
  const good = secretOf(flow);
  const wrong = secretOf(flow, "Wrong");
  const fill = async (page: Page, secret: Secret): Promise<void> => {
    for (const [name, label] of Object.entries(labels[flow])) {
      await page
        .getByLabel(label, { exact: true })
        .fill(secret[name] ?? "", { timeout: 10_000 });
    }
    await page.getByRole("button", { name: "Connect" }).click();
  };

  test(`${flow}: the page has the form of the request, and nobody can put it in a page of theirs`, async (t) => {
    const api = new Api(flow);
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    const begun = await browser.begin();
    const address = `${RUNS_OF[flow]}/${begun.runId}/human`;
    const response = await browser.get(address);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    const policy = response.headers.get("content-security-policy") ?? "";
    for (const rule of [
      "default-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      // A page that goes wrong must not send the form by itself: the secret would be
      // in the address.
      "form-action 'none'",
    ]) {
      assert.ok(policy.includes(rule), `${rule} is not in ${policy}`);
    }
    assert.doesNotMatch(policy, /unsafe-|\*|https?:/);

    const { page } = await browserOf(t, host);
    await page.goto(ORIGIN + address);
    const spec = collecting(begun).interface;
    await page.getByRole("heading", { name: spec.title }).waitFor();
    assert.ok((await page.locator("body").innerText()).includes(spec.body));
    for (const { name, label, kind } of spec.fields ?? []) {
      const field = page.getByLabel(label, { exact: true });
      assert.equal(label, labels[flow][name]);
      assert.equal(
        await field.getAttribute("type"),
        kind === "secret" ? "password" : "text",
      );
      assert.equal(await field.inputValue(), "");
    }
  });

  test(`${flow}: a person enters a wrong secret, is told, enters the right one and is back`, async (t) => {
    const api = new Api(flow);
    api.knows(good);
    const host = openCredential(t, flow, [api]);
    const begun = await host.as().begin();
    const { page, seen, posted } = await browserOf(t, host);
    await page.goto(`${ORIGIN}${RUNS_OF[flow]}/${begun.runId}/human`);
    await fill(page, wrong);
    // It says so where a screen reader hears it.
    await page
      .locator('[role="status"], [role="alert"]')
      .filter({ hasText: /\S/ })
      .first()
      .waitFor({ timeout: 10_000 });
    assert.equal(api.times(wrong), 1);
    for (const [name, label] of Object.entries(labels[flow])) {
      if (name === "username") continue;
      const field = page.getByLabel(label, { exact: true });
      assert.equal(await field.inputValue(), "", "it is not left in the page");
    }
    await fill(page, good);
    await isBack(page, begun.runId);
    assert.equal((await host.as().state(begun.runId)).status, "success");
    assert.equal(api.times(good), 1);
    assert.equal(posted.filter((body) => body.includes(CANARY)).length, 2);
    for (const each of seen) {
      assert.ok(
        !each.includes(CANARY),
        "in an address, the console or an answer",
      );
    }
  });

  test(`${flow}: a person who declines, or whose secret has to wait, is sent back`, async (t) => {
    for (const does of ["declines", "waits"] as const) {
      const api = new Api(flow);
      api.instead.push(says(429, { "retry-after": "120" }));
      const host = openCredential(t, flow, [api]);
      const begun = await host.as().begin();
      const { page } = await browserOf(t, host);
      await page.goto(`${ORIGIN}${RUNS_OF[flow]}/${begun.runId}/human`);
      if (does === "waits") await fill(page, good);
      else await page.getByRole("button", { name: "Not now" }).click();
      await isBack(page, begun.runId);
      const { status } = await host.as().state(begun.runId);
      assert.equal(status, does === "waits" ? "waiting" : "failed");
    }
  });

  test(`${flow}: where nothing is asked for the page sends the person back`, async (t) => {
    const api = new Api(flow);
    api.knows(good);
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    const begun = await browser.begin();
    assert.equal((await browser.enter(begun, good)).status, "success");
    const response = await browser.get(`${RUNS_OF[flow]}/${begun.runId}/human`);
    assert.equal(response.status, 303);
    const to = new URL(response.headers.get("location") ?? "");
    assert.equal(to.origin + to.pathname, `${ORIGIN}/workspace`);
    assert.ok([...to.searchParams.values()].includes(begun.runId));
  });
}
