import { test, expect } from "@playwright/test";
import { fixture, profiles, videos } from "./fixtures";

test("phone timer and sender filter", async ({ page }, info) => {
  const requests = await fixture(page, "parent");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/parent/controls");
  const card = page.locator("section.panel").filter({
    has: page.getByRole("heading", {
      name: profiles[0].display_name,
      exact: true,
    }),
  });
  await card.getByLabel("Custom minutes").fill("12");
  await expect(card.getByText(/Estimated end/)).toBeVisible();
  await expect(
    card.getByRole("button", { name: "Give 12 minutes" }),
  ).toBeEnabled();
  expect(requests.filter((r) => r.path.endsWith("session-timer"))).toHaveLength(
    0,
  );
  await page.screenshot({ path: info.outputPath("timer.png") });
  await card.getByRole("button", { name: "Give 12 minutes" }).dblclick();
  await expect
    .poll(() => requests.filter((r) => r.path.endsWith("session-timer")).length)
    .toBe(1);
  expect(
    requests.find((r) => r.path.endsWith("session-timer"))?.body,
  ).toMatchObject({
    action: "start",
    duration_minutes: 12,
    expected_revision: 0,
  });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.addStyleTag({ content: "html{font-size:125%!important}" });
  await page.screenshot({ path: info.outputPath("large.png") });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(320);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/parent/inbox");
  await page.getByLabel("Requested by").selectOption(profiles[0].id);
  await expect(
    page.getByText("No pending requests from this child"),
  ).toBeVisible();
  await page.getByLabel("Requested by").selectOption(profiles[1].id);
  await expect(page.getByText("Lego trains")).toBeVisible();
  await page.screenshot({ path: info.outputPath("inbox.png") });
  await page.getByLabel("Requested by").selectOption("");
  await expect(page.getByText("Lego trains")).toBeVisible();
});
test("shared gate removes controls across routes, expiry, reload and restoration", async ({
  page,
}, info) => {
  test.skip(
    process.env.WATCHNEST_SHARED_IPAD !== "1",
    "Run on isolated shared candidate",
  );
  await fixture(page, "child");
  await page.setViewportSize({ width: 1024, height: 768 });
  let open = true;
  const deadline = Date.now() + 4600;
  await page.route("**/api/viewing-window", (r) =>
    r.fulfill({
      json: {
        allowed: open,
        serverNow: new Date().toISOString(),
        expiresAt: new Date(deadline).toISOString(),
      },
    }),
  );
  await page.goto("/watch/home");
  await expect(page.getByText("Build a paper rocket").first()).toBeVisible();
  await expect(page.getByText("Time’s up for now")).toBeVisible({
    timeout: 6000,
  });
  open = false;
  await page.screenshot({ path: info.outputPath("stopped.png") });
  for (const path of [
    "/watch",
    "/watch/player/" + videos[0].id,
    "/watch/profile/" + profiles[1].id + "/home",
  ]) {
    await page.goto(path);
    await expect(page.getByText("Time’s up for now")).toBeVisible();
    await expect(
      page.locator("button:visible,a:visible,iframe,video,audio"),
    ).toHaveCount(0);
  }
  await page.goBack();
  await page.reload();
  await expect(page.getByText("Time’s up for now")).toBeVisible();
  await page.route("**/api/viewing-window", (r) =>
    r.fulfill({
      json: {
        allowed: true,
        serverNow: new Date().toISOString(),
        expiresAt: null,
      },
    }),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page).toHaveURL(/watch\/home/);
  await expect(page.locator("iframe")).toHaveCount(0);
});
test("recognized device switches without Parent elevation but still asks for optional PIN", async ({
  page,
}) => {
  test.skip(
    process.env.WATCHNEST_SHARED_IPAD !== "1",
    "Isolated shared candidate",
  );
  const changes = await fixture(page, "child");
  await page.route("**/api/viewing-window", (r) =>
    r.fulfill({
      json: {
        allowed: true,
        expiresAt: null,
        serverNow: new Date().toISOString(),
      },
    }),
  );
  await page.route("**/api/auth/device", (r) =>
    r.fulfill({
      json: {
        shared_viewing: true,
        parent_pin_set: true,
        profiles,
        active_profile_id: profiles[0].id,
      },
    }),
  );
  await page.goto("/watch");
  await page.getByRole("button", { name: /Ari profile photo/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: /Benny profile photo/ }).click();
  await expect(page).toHaveURL(/watch\/home/);
  expect(
    changes.filter((c) => c.path === "/api/auth/child").map((c) => c.body),
  ).toEqual([{ profileId: profiles[2].id }]);
});

test("shared mode removes a running synthetic frame on remote denial and rejects reload", async ({
  page,
}) => {
  test.skip(
    process.env.WATCHNEST_SHARED_IPAD !== "1",
    "Isolated shared candidate",
  );
  await page.addInitScript(() => {
    class MockPlayer {
      frame: HTMLIFrameElement;
      events: any;
      constructor(frame: HTMLIFrameElement, options: any) {
        this.frame = frame;
        this.events = options.events;
        window.setTimeout(() => this.events.onReady({ target: this }), 0);
      }
      getIframe() {
        return this.frame;
      }
      getVideoData() {
        return { video_id: this.frame.src.split("/embed/")[1]?.split("?")[0] };
      }
      getVideoUrl() {
        return `https://www.youtube.com/watch?v=${this.getVideoData().video_id}`;
      }
      playVideo() {
        this.events.onStateChange({ target: this, data: 1 });
      }
      pauseVideo() {
        (window as any).__timerPaused = true;
      }
      setVolume() {}
      getCurrentTime() {
        return 0;
      }
      getDuration() {
        return 180;
      }
      getPlayerState() {
        return 1;
      }
      destroy() {
        (window as any).__timerDestroyed = true;
        this.frame.remove();
      }
    }
    (window as any).YT = { Player: MockPlayer };
  });

  const events = await fixture(page, "child");
  let allowed = true;
  await page.route("**/api/viewing-window", (r) =>
    r.fulfill({
      json: {
        allowed,
        expiresAt: null,
        serverNow: new Date().toISOString(),
        receipts: [{ id: profiles[1].id, revision: allowed ? 1 : 2 }],
        revision: allowed ? 1 : 2,
        profileId: profiles[1].id,
      },
    }),
  );
  await page.route("**/api/child/session-access", (r) =>
    r.fulfill({
      json: {
        session_access: {
          enabled: false,
          allowed: true,
          revision: 1,
          state: "unlimited",
          expiresAt: null,
          serverNow: new Date().toISOString(),
        },
      },
    }),
  );
  await page.route("https://www.youtube-nocookie.com/**", (r) =>
    r.fulfill({ body: "", contentType: "text/html" }),
  );
  await page.goto("/watch/player/" + videos[0].id);
  await expect(page.locator("iframe")).toBeVisible();
  allowed = false;
  await expect(page.getByText("Time’s up for now")).toBeVisible();
  await expect(page.locator("iframe,button:visible,a:visible")).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => (window as any).__timerDestroyed))
    .toBe(true);
  await expect
    .poll(() =>
      events.some(
        (e) =>
          e.path === "/api/viewing-receipt" &&
          e.body.receipts[0].revision === 2,
      ),
    )
    .toBe(true);
  await page.reload();
  await expect(page.getByText("Time’s up for now")).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);
});
test("offline access waits for fresh authority and a newer stop wins on reconnect", async ({
  page,
}) => {
  test.skip(
    process.env.WATCHNEST_SHARED_IPAD !== "1",
    "Isolated shared candidate",
  );
  await fixture(page, "child");
  let allowed = true;
  await page.route("**/api/viewing-window", (r) =>
    r.fulfill({
      json: { allowed, expiresAt: null, serverNow: new Date().toISOString() },
    }),
  );
  await page.goto("/watch/home");
  await expect(page.getByText("Build a paper rocket").first()).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(page.locator("a:visible,button:visible,iframe")).toHaveCount(0);
  allowed = false;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByText("Time’s up for now")).toBeVisible();
});
