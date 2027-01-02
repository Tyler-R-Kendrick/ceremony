import { test, expect } from "../fixtures/browser-test.js";
import { teachingGitHubFixture } from "../fixtures/teaching-github.js";

test.use({
  trace: "off",
  video: "off",
  screenshot: "off",
  actionTimeout: 15000,
});

test("AC-43: real static worker update and account switch preserve pending authorization boundaries", async ({
  page,
  context,
}) => {
  test.setTimeout(90000);
  const fixture = await teachingGitHubFixture(4395, { hostContinuation: true });
  try {
    await fixture.login(context, "pwa-owner");
    await fixture.providerPages(context);
    await page.goto(`${fixture.origin}/?connector=github`);
    await expect(
      page.getByRole("button", { name: "Connect GitHub", exact: true }),
    ).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const registration = await navigator.serviceWorker.getRegistration();
          return (
            registration?.active?.state ??
            registration?.installing?.state ??
            "missing"
          );
        }),
      )
      .toBe("activated");
    await page.reload();
    await expect
      .poll(() => page.evaluate(() => !!navigator.serviceWorker.controller))
      .toBe(true);
    await page
      .getByLabel("GitHub account or organization")
      .fill("fixture-owner");
    await page
      .getByRole("button", { name: "Connect GitHub", exact: true })
      .click();
    await expect(
      page.getByRole("link", { name: "Continue with GitHub", exact: true }),
    ).toBeVisible();
    const url = page.url();
    const runId = new URL(url).searchParams.get("teachingRun")!;
    const before = { ...fixture.effects };
    fixture.updateStaticRelease();
    await page.evaluate(async () => {
      await (await navigator.serviceWorker.ready).update();
    });
    // The pending authorization is on screen before the static update, so
    // "undisturbed" below is a comparison rather than an assumption.
    await expect(
      page.getByRole("link", { name: "Continue with GitHub", exact: true }),
    ).toBeVisible();
    // Install and update live in the app's own top bar, which the drawer's
    // scrim covers, so the drawer closes first. Its own Close button rather
    // than Escape: a key goes to whatever holds focus, and after a service
    // worker update in WebKit that is not reliably this document — the button
    // is also what a person would reach for. Closing touches neither the run
    // nor the URL. Both surfaces stay mounted so the studio survives a glance
    // at the directory, which puts a second, inert copy of these controls in
    // the document; the banner is the one a person can actually reach.
    await page
      .getByRole("dialog", { name: "Add Connection" })
      .getByRole("button", { name: "Close", exact: true })
      .click();
    const topBar = page.getByRole("banner");
    await topBar.getByText("Install app", { exact: true }).click();
    await expect(topBar.getByRole("button", { name: /update/i })).toBeVisible();
    await topBar.getByRole("button", { name: /update/i }).click();
    await expect
      .poll(() =>
        page.evaluate(
          async () =>
            !(await navigator.serviceWorker.getRegistration())?.waiting,
        ),
      )
      .toBe(true);
    expect(page.url()).toBe(url);
    expect(fixture.effects).toEqual(before);
    // First the claim about *this* page: the run is still in this document
    // after the shell was replaced. The drawer hides its region, it does not
    // unmount it, so the link is asked for by content rather than by role —
    // a hidden subtree exposes no roles. Reloading first would have re-fetched
    // the authorization from the server and passed either way, which is no
    // longer an assertion about surviving the update.
    expect(
      await page.evaluate(() =>
        [...document.querySelectorAll("a")].some(
          (anchor) => anchor.textContent?.trim() === "Continue with GitHub",
        ),
      ),
    ).toBe(true);
    // Then the separate claim that the resume link still works: returning to
    // it lands on the same pending authorization, because the update swapped
    // the static files and not the run.
    // A CI report holds only the line that failed, so each stage has its own:
    // the app and not the offline page, the run read, then the link.
    const resumed = page.waitForResponse(
      (response) =>
        decodeURIComponent(new URL(response.url()).pathname) ===
          `/api/v1/teaching/runs/${runId}` && response.ok(),
    );
    await page.goto(url);
    await expect(page).not.toHaveTitle(/offline/);
    await resumed;
    await expect(
      page.getByRole("link", { name: "Continue with GitHub", exact: true }),
    ).toBeVisible();

    await fixture.login(context, "different-pwa-owner");
    expect(
      (
        await context.request.get(
          `${fixture.origin}/api/v1/teaching/runs/${runId}`,
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await context.request.post(
          `${fixture.origin}/api/v1/teaching/runs/${runId}/advance`,
          {
            headers: { origin: fixture.origin },
            data: {
              revision: 1,
              nodeId: "prepare",
              commandId: "foreign-command",
            },
          },
        )
      ).status(),
    ).toBe(403);
    // No link is there while the page still loads either, so the page has to have
    // asked for the run and been refused before its absence says anything.
    const refused = page.waitForResponse(
      (response) =>
        decodeURIComponent(new URL(response.url()).pathname) ===
        `/api/v1/teaching/runs/${runId}`,
    );
    await page.reload();
    expect((await refused).status()).toBe(403);
    await expect(
      page.getByRole("link", { name: "Continue with GitHub", exact: true }),
    ).toHaveCount(0);
    expect(fixture.effects).toEqual(before);
    await fixture.login(context, "pwa-owner");
    await page.goto(url);
    await page
      .getByRole("link", { name: "Continue with GitHub", exact: true })
      .click();
    await expect(
      page.getByRole("link", { name: "Approve fixture app" }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Approve fixture app" }).click();
    await page
      .getByRole("link", { name: "Continue with GitHub", exact: true })
      .click();
    await page
      .getByRole("link", { name: "Approve fixture installation" })
      .click();
    await expect(
      page.getByRole("heading", { name: "GitHub connection verified" }),
    ).toBeVisible();
    expect(fixture.effects.conversions).toBe(1);
    expect(fixture.effects.tokens).toBe(1);
    const cached = await page.evaluate(async () => {
      const paths: string[] = [];
      for (const name of await caches.keys())
        for (const request of await (await caches.open(name)).keys())
          paths.push(new URL(request.url).pathname);
      return paths;
    });
    expect(
      cached.every((path) =>
        ["/offline.html", "/icon.svg", "/manifest.webmanifest"].includes(path),
      ),
    ).toBe(true);
  } finally {
    await fixture.close();
  }
});
