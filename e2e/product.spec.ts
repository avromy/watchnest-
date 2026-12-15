import { test, expect } from "@playwright/test";
import { dashboard, fixture } from "./fixtures";
test.beforeEach(async ({ page }) => {
  page.on("pageerror", (error) => console.error("PAGEERROR", error.stack));
  page.on("console", (message) => {
    if (message.type() === "error") console.error("BROWSER", message.text());
  });
});
test.afterEach(async ({ page }, info) => {
  if (info.status !== info.expectedStatus) {
    await page
      .screenshot({ path: info.outputPath("failure.png"), fullPage: true })
      .catch(() => {});
    console.log(
      await page
        .evaluate(() => ({
          viewport: [innerWidth, innerHeight],
          bodyRect: document.body.getBoundingClientRect().toJSON(),
          heading: [...document.querySelectorAll("h1")].map((e) => ({
            text: e.textContent,
            style: getComputedStyle(e).display,
            rect: e.getBoundingClientRect().toJSON(),
          })),
          bodyStyle: getComputedStyle(document.body).display,
        }))
        .catch(() => ({ closed: true })),
    );
  }
});

test("real HTTP: absent infrastructure fails closed; no sample family or iframe", async ({
  page,
  request,
}) => {
  const session = await request.get("/api/session");
  expect(await session.json()).toEqual({ role: null, configured: false });
  const denied = await request.get(
    "/api/child/player?videoId=10000000-0000-4000-8000-000000000001",
  );
  expect(denied.status()).toBe(503);
  const cross = await request.post("/api/parent/videos", {
    headers: { Origin: "https://evil.test" },
    data: {},
  });
  expect(cross.status()).toBe(403);
  await page.goto("/watch/player/10000000-0000-4000-8000-000000000001");
  await expect(
    page.getByRole("heading", { name: "The video player didn’t start" }),
  ).toBeVisible();
  expect(await page.locator("iframe").count()).toBe(0);
});
test("real HTTP: public entry, protected parent redirect, and unknown page", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.goto("/parent/dashboard");
  await expect(page).toHaveURL(/\/login$/);
  await page.goto("/this-page-does-not-exist");
  await expect(
    page.getByRole("heading", { name: "This page isn’t here." }),
  ).toBeVisible();
});
test("synthetic UI: parent navigation covers management, inbox, and independent access", async ({
  page,
}) => {
  await fixture(page, "parent");
  await page.goto("/parent/dashboard");
  await expect(
    page.getByRole("heading", { name: "Family overview" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Their libraries" }),
  ).toBeVisible();
  await expect(
    page.locator("article").filter({ has: page.getByRole("heading", { name: "Ari", exact: true }) }),
  ).toContainText("3 approved videos");
  await expect(
    page.locator("article").filter({ has: page.getByRole("heading", { name: "Miri", exact: true }) }),
  ).toContainText("0 approved videos");
  await expect(
    page.getByRole("heading", { name: "Their libraries", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/assignments/i)).toHaveCount(0);
  await page.getByRole("link", { name: "Family", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Miri", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Eli", exact: true }),
  ).toBeVisible();
  await page.getByRole("navigation", { name: "Parent navigation" }).getByRole("link", { name: /Requests/ }).click();
  await expect(
    page.getByRole("heading", { name: "Lego trains" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Find a video" }).click();
  await expect(page.getByRole("searchbox", { name: "Search" })).toHaveValue(
    "Lego trains",
  );
});
test("synthetic UI: child searches local library and asks parent on no match", async ({
  page,
}) => {
  const changes = await fixture(page, "child");
  await page.goto("/watch/home");
  await expect(page.getByText("Ari", { exact: true })).toBeVisible();
  // Recurring entry lands directly in the approved library: no duplicate Home.
  await expect(page.getByRole("heading", { name: "Your library", exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "WatchNest", exact: true }).getByRole("button")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Home", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Library", exact: true }).click();
  const search = page.getByPlaceholder("Search your library");
  await search.fill("paper");
  await expect(page.getByRole("link", { name: "Play Build a paper rocket", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Collections", exact: true })).toHaveCount(0);
  await search.fill("");
  await expect(page.getByRole("heading", { name: "Collections", exact: true })).toBeVisible();
  await search.fill("no matching dinosaur");
  await expect(page.getByRole("heading", { name: "Collections", exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Nothing found" }),
  ).toBeVisible();
  await page.getByRole("button", { name: /Ask Parent for/ }).click();
  await expect(
    page.getByRole("heading", { name: "What would you love to watch?", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Send request" }).click();
  await expect(
    page.getByRole("heading", { name: "Sent to Parent" }),
  ).toBeVisible();
  expect(
    changes.some(
      (c) =>
        c.path === "/api/child/requests" && c.body.message.includes("dinosaur"),
    ),
  ).toBe(true);
});

test("synthetic UI: a video-card tap requests immersive playback before navigation", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(Element.prototype, "requestFullscreen", {
      configurable: true,
      value: () => {
        window.sessionStorage.setItem("immersive-requested", "yes");
        return Promise.reject(new Error("synthetic fullscreen denial"));
      },
    });
  });
  await fixture(page, "child");
  await page.route("https://www.youtube.com/iframe_api", (route) =>
    route.abort(),
  );
  await page.route("https://www.youtube-nocookie.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "" }),
  );
  await page.goto("/watch/home");
  await page
    .getByRole("link", { name: "Play Build a paper rocket" })
    .first()
    .click();
  await expect(page).toHaveURL(/\/watch\/player\//);
  expect(
    await page.evaluate(() =>
      window.sessionStorage.getItem("immersive-requested"),
    ),
  ).toBe("yes");
});

test("synthetic UI: WatchNest deadline destroys playback and blocks reload", async ({ page }) => {
  await page.addInitScript(() => {
    class MockPlayer {
      frame: HTMLIFrameElement;
      events: any;
      constructor(frame: HTMLIFrameElement, options: any) {
        this.frame = frame;
        this.events = options.events;
        window.setTimeout(() => this.events.onReady({ target: this }), 0);
      }
      getIframe() { return this.frame; }
      getVideoData() { return { video_id: this.frame.src.split("/embed/")[1]?.split("?")[0] }; }
      getVideoUrl() { return `https://www.youtube.com/watch?v=${this.getVideoData().video_id}`; }
      playVideo() { this.events.onStateChange({ target: this, data: 1 }); }
      pauseVideo() { (window as any).__timerPaused = true; }
      setVolume() {}
      getCurrentTime() { return 0; }
      getDuration() { return 180; }
      getPlayerState() { return 1; }
      destroy() { (window as any).__timerDestroyed = true; this.frame.remove(); }
    }
    (window as any).YT = { Player: MockPlayer };
  });
  await fixture(page, "child");
  let expiresAt = Date.now() + 500;
  await page.route("**/api/child/player?**", (route) => {
    const expired = Date.now() >= expiresAt;
    route.fulfill({
      status: expired ? 403 : 200,
      contentType: "application/json",
      body: JSON.stringify(expired ? { error: "Time’s up for now. Ask Parent for more time." } : {
        profile: dashboard.profiles[1], video: dashboard.videos[0], next: null,
        safe_playback_enabled: true,
        session_access: { enabled: true, allowed: true, serverNow: new Date().toISOString(), expiresAt: new Date(expiresAt).toISOString(), remainingSeconds: Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000)), pausedSeconds: null, revision: 1, state: "active" },
      }),
    });
  });
  await page.route("**/api/child/session-access", (route) => {
    const expired = Date.now() >= expiresAt;
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        session_access: {
          enabled: true,
          allowed: !expired,
          serverNow: new Date().toISOString(),
          expiresAt: new Date(expiresAt).toISOString(),
          remainingSeconds: Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)),
          pausedSeconds: null,
          revision: 1,
          state: expired ? "expired" : "active",
        },
      }),
    });
  });
  await page.route("https://www.youtube-nocookie.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "" }));
  await page.goto(`/watch/player/${dashboard.videos[0].id}`);
  await expect(page.locator("iframe")).toBeVisible();
  // A Parent extension received while the player is open must replace the
  // stale client deadline without rebuilding the player.
  expiresAt = Date.now() + 900;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForTimeout(600);
  await expect(page.locator("iframe")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Time’s up for now" })).toBeVisible({ timeout: 4000 });
  await expect(page.locator("iframe")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__timerDestroyed)).toBe(true);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Time’s up for now" })).toBeVisible();
});

test("synthetic UI: Parent phone controls one remote profile timer", async ({ page }) => {
  const changes = await fixture(page, "parent");
  let statusRequests = 0;
  await page.route("**/api/parent/session-status", (route) => {
    statusRequests += 1;
    if (statusRequests > 1) {
      return route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Temporarily unavailable" }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        serverNow: new Date().toISOString(),
        profiles: dashboard.profiles.map((profile, index) => ({
          id: profile.id,
          session_duration_minutes: index === 0 ? 20 : null,
          session_expires_at:
            index === 0 ? new Date(Date.now() + 15 * 60_000).toISOString() : null,
          session_paused_seconds: null,
          session_state_revision: index === 0 ? 4 : 0,
          session_updated_at: new Date().toISOString(),
          access: {
            enabled: index === 0,
            allowed: true,
            expiresAt:
              index === 0 ? new Date(Date.now() + 15 * 60_000).toISOString() : null,
            remainingSeconds: index === 0 ? 900 : null,
            pausedSeconds: null,
            revision: index === 0 ? 4 : 0,
            state: index === 0 ? "active" : "unlimited",
          },
          devices:
            index === 0
              ? [{
                  device_id: "40000000-0000-4000-8000-000000000001",
                  timer_last_seen_at: new Date().toISOString(),
                  timer_ack_revision: 4,
                  timer_playback_active: true,
                }, {
                  // An older session for the same household device must not
                  // replace its newest acknowledgement.
                  device_id: "40000000-0000-4000-8000-000000000001",
                  timer_last_seen_at: new Date(Date.now() - 60_000).toISOString(),
                  timer_ack_revision: 1,
                  timer_playback_active: false,
                }, {
                  device_id: "40000000-0000-4000-8000-000000000002",
                  timer_last_seen_at: new Date(Date.now() - 120_000).toISOString(),
                  timer_ack_revision: 2,
                  timer_playback_active: false,
                }]
              : [],
        })),
      }),
    });
  });
  await page.goto("/parent/controls");
  const miri = page.locator("section.panel").filter({
    has: page.getByRole("heading", { name: "Miri", exact: true }),
  });
  await expect(miri).toContainText(
    "1 child device connected · latest change received · player open · 1 other device offline or unconfirmed",
  );
  await miri.getByRole("button", { name: "15 min", exact:true }).click();
  await miri.getByRole("button", { name: "Add 15 minutes" }).click();
  await expect.poll(() =>
    changes.some(
      (change) =>
        change.path === "/api/parent/session-timer" &&
        change.body.profile_id === dashboard.profiles[0].id &&
        change.body.action === "extend" &&
        change.body.duration_minutes === 15,
    ),
  ).toBe(true);
  await miri.getByRole("button", { name: "End session" }).click();
  await expect.poll(() =>
    changes.some(
      (change) =>
        change.path === "/api/parent/session-timer" &&
        change.body.action === "end",
    ),
  ).toBe(true);
  await expect(miri).toContainText("Remote device status is unavailable", { timeout: 6000 });
  await expect(miri.getByRole("button", { name: "Add 15 minutes" })).toBeDisabled();
});

test("synthetic UI: bounded Discover creates a request without a playable result", async ({ page }) => {
  Object.assign(dashboard.profiles[1], {
    discover_enabled: true,
    discovery_topics: ["Drawing"],
    discovery_channels: [],
  });
  await fixture(page, "child");
  const discoveryProfile = { ...dashboard.profiles[1], discover_enabled: true, discovery_topics: ["Drawing"], discovery_channels: [] };
  let requested = false;
  await page.route("**/api/child/library", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ profile: discoveryProfile, videos: dashboard.videos, collections: dashboard.collections }) }));
  await page.route("**/api/child/discover?**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ results: [{ youtube_video_id: "newvideo123", title: "Draw a fox", channel_title: "Little Makers", thumbnail_url: "", duration_seconds: 600, request_token: "signed-candidate-token-that-is-long-enough" }] }) }));
  await page.route("**/api/child/requests", async (route) => {
    if (route.request().method() === "POST") {
      requested = true;
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ requests: requested ? [{ id: "request-1", kind: "video", message: "Draw a fox", status: "pending", created_at: new Date().toISOString(), youtube_video_id: "newvideo123", video_title: "Draw a fox" }] : [] }) });
  });
  await page.goto("/watch/home");
  await page.getByRole("button", { name: "Discover", exact: true }).click();
  await page.getByLabel("What do you want to find?").fill("fox");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Draw a fox" })).toBeVisible();
  await expect(page.locator(".discover-results iframe, .discover-results a")).toHaveCount(0);
  await page.getByRole("button", { name: "Ask Parent", exact: true }).click();
  await expect(page.getByRole("button", { name: "Waiting for Parent" })).toBeVisible();
  expect(requested).toBe(true);
  Object.assign(dashboard.profiles[1], {
    discover_enabled: false,
    discovery_topics: [],
    discovery_channels: [],
  });
});

test("synthetic UI: shared device opens the profile picker and Parent Mode stays protected", async ({
  page,
}) => {
  const changes = await fixture(page, "parent");
  await page.goto("/watch");
  await expect(
    page.getByRole("heading", { name: "Who’s watching?" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: /Miri/ })).toBeVisible();
  await page.getByRole("button", { name: "Parent Mode" }).click();
  await expect(
    page.getByRole("heading", { name: "Parent Mode" }),
  ).toBeVisible();
  await page.getByLabel("4-digit PIN").fill("1234");
  await expect
    .poll(() =>
      changes.some((change) => change.path === "/api/auth/parent-mode"),
    )
    .toBe(true);
});
test("synthetic UI: mobile and tablet pages fit viewport", async ({ page }) => {
  await fixture(page, "parent");
  for (const width of [
    360, 390, 412, 520, 640, 768, 900, 1024, 1180, 1280, 1440,
  ]) {
    await page.setViewportSize({ width, height: 900 });
    for (const path of [
      "/parent/children",
      "/parent/library",
      "/parent/add-video",
      "/parent/settings",
    ]) {
      await page.goto(path);
      await expect(page.locator("main h1")).toBeVisible();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth + 1,
      );
      expect(overflow).toBe(false);
    }
  }
  await page.unroute("**/api/**");
  await fixture(page, "child");
  for (const width of [360, 390, 768, 1024, 1180]) {
    await page.setViewportSize({ width, height: 900 });
    for (const path of ["/watch", "/watch/home"]) {
      await page.goto(path);
      await expect(page.locator("main h1")).toBeVisible();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth + 1,
      );
      expect(overflow).toBe(false);
    }
  }
  await page.unroute("**/api/**");
  await fixture(page, "parent");
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto("/parent/children");
  const dashboardBox = await page
    .getByRole("link", { name: "Overview", exact: true })
    .boundingBox();
  const settingsBox = await page
    .getByRole("link", { name: "Family", exact: true })
    .boundingBox();
  expect(dashboardBox).not.toBeNull();
  expect(settingsBox).not.toBeNull();
  expect(Math.abs(settingsBox!.y - dashboardBox!.y)).toBeLessThan(3);

  await page.goto("/parent/settings");
  await expect(
    page.getByRole("heading", { name: "1. Safe Playback" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "2. Enhanced YouTube protection" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "3. Dedicated WatchNest device" }),
  ).toBeVisible();
  await expect(page.getByText("Limited on iPad")).toBeVisible();
  const settingsLink = page.getByRole("link", {
    name: "Settings",
    exact: true,
  });
  const settingsBoxAfterScroll = await settingsLink.boundingBox();
  expect(settingsBoxAfterScroll).not.toBeNull();
  expect(settingsBoxAfterScroll!.x).toBeGreaterThanOrEqual(0);
  expect(
    settingsBoxAfterScroll!.x + settingsBoxAfterScroll!.width,
  ).toBeLessThanOrEqual(1024);
});

test("synthetic UI: Safe Playback is a mandatory Child Mode boundary", async ({
  page,
}) => {
  await fixture(page, "parent");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/parent/settings");
  const card = page.locator("article").filter({
    has: page.getByRole("heading", { name: "1. Safe Playback" }),
  });
  await expect(card.getByText("Always on", { exact: true })).toBeVisible();
  await expect(card.getByRole("checkbox")).toHaveCount(0);
  const activeSettings = page.getByRole("link", {
    name: "Settings",
    exact: true,
  });
  const activeBox = await activeSettings.boundingBox();
  expect(activeBox).not.toBeNull();
  expect(activeBox!.x).toBeGreaterThanOrEqual(0);
  expect(activeBox!.x + activeBox!.width).toBeLessThanOrEqual(390);
});

test("synthetic UI: Made-for-Kids playback is manual, contained, and identity-monitored", async ({
  page,
  context,
}) => {
  await page.addInitScript(() => {
    class MockPlayer {
      frame: HTMLIFrameElement;
      events: any;
      currentId: string;
      constructor(frame: HTMLIFrameElement, options: any) {
        this.frame = frame;
        this.events = options.events;
        this.currentId = frame.src.split("/embed/")[1]?.split("?")[0] || "";
        (window as any).__watchnestMockPlayer = this;
        window.setTimeout(() => this.events.onReady({ target: this }), 0);
      }
      getIframe() {
        return this.frame;
      }
      getVideoData() {
        return { video_id: this.currentId };
      }
      getVideoUrl() {
        return `https://www.youtube.com/watch?v=${this.currentId}`;
      }
      playVideo() {
        (window as any).__watchnestPlayCalls =
          ((window as any).__watchnestPlayCalls || 0) + 1;
        this.events.onStateChange({ target: this, data: 1 });
      }
      pauseVideo() {}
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
        this.frame.remove();
      }
    }
    (window as any).YT = { Player: MockPlayer };
  });
  await fixture(page, "child");
  await page.setViewportSize({ width: 1024, height: 768 });
  const madeForKids = { ...dashboard.videos[1], made_for_kids: true };
  await page.route("**/api/child/player?**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        profile: dashboard.profiles[1],
        video: madeForKids,
        next: null,
        safe_playback_enabled: true,
      }),
    }),
  );
  await page.route("https://www.youtube-nocookie.com/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<!doctype html>
        <a id="title" href="https://www.youtube.com/watch?v=escape" target="_top">Title</a>
        <a id="logo" href="https://www.youtube.com/" target="_blank">YouTube</a>
        <a id="deep" href="youtube://watch?v=escape" target="_top">App</a>
        <button id="popup" onclick="window.open('https://www.youtube.com/watch?v=escape')">Watch on YouTube</button>`,
    }),
  );
  await page.goto(`/watch/player/${madeForKids.id}`);
  const iframe = page.locator('iframe[title="A gentle piano lesson"]');
  await expect(iframe).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollHeight <= innerHeight + 1,
    ),
  ).toBe(true);
  const src = new URL((await iframe.getAttribute("src"))!);
  expect(src.origin).toBe("https://www.youtube-nocookie.com");
  expect(src.pathname).toBe(`/embed/${madeForKids.youtube_video_id}`);
  expect(src.searchParams.get("origin")).toBe(new URL(page.url()).origin);
  expect(src.searchParams.get("enablejsapi")).toBe("1");
  expect(src.searchParams.get("autoplay")).toBeNull();
  expect(src.searchParams.get("controls")).toBe("1");
  expect(src.searchParams.get("iv_load_policy")).toBe("3");
  expect(src.searchParams.get("playsinline")).toBe("1");
  expect(src.searchParams.get("rel")).toBe("0");
  expect(src.searchParams.get("fs")).toBeNull();
  expect(src.searchParams.get("disablekb")).toBeNull();
  expect(src.searchParams.get("modestbranding")).toBeNull();
  expect(src.searchParams.get("showinfo")).toBeNull();
  expect(await iframe.getAttribute("sandbox")).toBe(
    "allow-scripts allow-same-origin allow-presentation",
  );
  const provider = page.frameLocator('iframe[title="A gentle piano lesson"]');
  for (const selector of ["#title", "#logo", "#deep", "#popup"]) {
    await provider.locator(selector).click();
    await page.waitForTimeout(100);
    expect(page.url()).toContain("/watch/player/");
    expect(context.pages()).toHaveLength(1);
  }
  await expect(page.getByText(/Safe Playback is always on/i)).toBeVisible();
  await expect(page.getByText(/resume is off/i)).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__watchnestPlayCalls || 0)).toBe(0);
  await expect(page.getByRole("button", { name: "Play video" })).toHaveCount(0);
  await page.evaluate(() => (window as any).__watchnestMockPlayer.playVideo());
  expect(await page.evaluate(() => (window as any).__watchnestPlayCalls || 0)).toBe(1);
  await expect(
    page.getByRole("heading", { name: "That video isn’t in your library" }),
  ).toHaveCount(0);
  await page.evaluate(() => {
    const player = (window as any).__watchnestMockPlayer;
    player.currentId = "unapproved-related-video";
  });
  await expect(
    page.getByRole("heading", { name: "That video isn’t in your library" }),
  ).toBeVisible();
  await expect(iframe).toHaveCount(0);
});

test("synthetic UI: a stale false flag cannot disable mandatory containment", async ({
  page,
}) => {
  await page.addInitScript(() => {
    class MockPlayer {
      frame: HTMLIFrameElement;
      events: any;
      constructor(frame: HTMLIFrameElement, options: any) {
        this.frame = frame;
        this.events = options.events;
        window.setTimeout(() => this.events.onReady({ target: this }), 0);
      }
      getIframe() { return this.frame; }
      getVideoData() { return { video_id: this.frame.src.split("/embed/")[1]?.split("?")[0] }; }
      getVideoUrl() { return `https://www.youtube.com/watch?v=${this.frame.src.split("/embed/")[1]?.split("?")[0]}`; }
      playVideo() { this.events.onStateChange({ target: this, data: 1 }); }
      pauseVideo() {}
      setVolume() {}
      getCurrentTime() { return 0; }
      getDuration() { return 180; }
      getPlayerState() { return 1; }
      destroy() { this.frame.remove(); }
    }
    (window as any).YT = { Player: MockPlayer };
  });
  await fixture(page, "child");
  const madeForKids = { ...dashboard.videos[1], made_for_kids: true };
  await page.route("**/api/child/player?**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        profile: dashboard.profiles[1],
        video: madeForKids,
        next: null,
        safe_playback_enabled: false,
      }),
    }),
  );
  await page.route("https://www.youtube-nocookie.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "" }),
  );
  await page.goto(`/watch/player/${madeForKids.id}`);
  const iframe = page.locator("iframe");
  await expect(iframe).toBeVisible();
  expect(await iframe.getAttribute("sandbox")).toBe(
    "allow-scripts allow-same-origin allow-presentation",
  );
  await expect(page.getByText(/Safe Playback is always on/i)).toBeVisible();
});

test("synthetic UI: post-ready same-frame recommendation navigation fails closed", async ({
  page,
}) => {
  await page.addInitScript(() => {
    class MockPlayer {
      frame: HTMLIFrameElement;
      events: any;
      constructor(frame: HTMLIFrameElement, options: any) {
        this.frame = frame;
        this.events = options.events;
        window.setTimeout(() => this.events.onReady({ target: this }), 0);
      }
      getIframe() { return this.frame; }
      getVideoData() { return { video_id: this.frame.src.split("/embed/")[1]?.split("?")[0] }; }
      getVideoUrl() { return `https://www.youtube.com/watch?v=${this.frame.src.split("/embed/")[1]?.split("?")[0]}`; }
      playVideo() {}
      pauseVideo() {}
      setVolume() {}
      getCurrentTime() { return 0; }
      getDuration() { return 180; }
      getPlayerState() { return 1; }
      destroy() { this.frame.remove(); }
    }
    (window as any).YT = { Player: MockPlayer };
  });
  await fixture(page, "child");
  const video = dashboard.videos[0];
  await page.route("https://www.youtube-nocookie.com/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<a id="related-self" href="https://www.youtube-nocookie.com/embed/unapproved-related" target="_self">More videos</a>`,
    }),
  );
  await page.goto(`/watch/player/${video.id}`);
  const iframe = page.locator(`iframe[title="${video.title}"]`);
  await expect(iframe).toBeVisible();
  await page.frameLocator(`iframe[title="${video.title}"]`).locator("#related-self").click();
  await expect(
    page.getByRole("heading", { name: "That video isn’t in your library" }),
  ).toBeVisible();
  await expect(iframe).toHaveCount(0);
});

test("synthetic UI: pre-ready same-frame recommendation navigation fails closed", async ({
  page,
}) => {
  await page.addInitScript(() => {
    class SlowReadyPlayer {
      frame: HTMLIFrameElement;
      events: any;
      constructor(frame: HTMLIFrameElement, options: any) {
        this.frame = frame;
        this.events = options.events;
        (window as any).__watchnestMockPlayer = this;
        window.setTimeout(() => this.events.onReady({ target: this }), 5000);
      }
      getIframe() { return this.frame; }
      getVideoData() { return { video_id: this.frame.src.split("/embed/")[1]?.split("?")[0] }; }
      getVideoUrl() { return this.frame.src; }
      playVideo() {}
      pauseVideo() {}
      setVolume() {}
      getCurrentTime() { return 0; }
      getDuration() { return 180; }
      getPlayerState() { return -1; }
      destroy() { this.frame.remove(); }
    }
    (window as any).YT = { Player: SlowReadyPlayer };
  });
  await fixture(page, "child");
  await page.route("https://www.youtube-nocookie.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "" }),
  );
  const video = dashboard.videos[0];
  await page.goto(`/watch/player/${video.id}`);
  const frame = page.locator(`iframe[title="${video.title}"]`);
  await expect(frame).toBeVisible();
  await frame.evaluate((node) => node.dispatchEvent(new Event("load")));
  await expect(
    page.getByRole("heading", { name: "That video isn’t in your library" }),
  ).toBeVisible();
  await expect(frame).toHaveCount(0);
});

test("synthetic UI: Safe Playback still fails closed when monitored playback cannot initialize", async ({
  page,
}) => {
  await fixture(page, "child");
  await page.route("https://www.youtube.com/iframe_api", (route) =>
    route.abort(),
  );
  await page.route("https://www.youtube-nocookie.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "" }),
  );
  const video = dashboard.videos[0];
  await page.goto(`/watch/player/${video.id}`);
  await expect(
    page.getByRole("heading", { name: "The video player didn’t start" }),
  ).toBeVisible();
  await expect(page.locator(`iframe[title="${video.title}"]`)).toHaveCount(0);
});

test("synthetic UI: transiently missing iPad player identity does not reject the approved video", async ({
  page,
}) => {
  await page.addInitScript(() => {
    class MockPlayer {
      frame: HTMLIFrameElement;
      events: any;
      identityReads = 0;
      constructor(frame: HTMLIFrameElement, options: any) {
        this.frame = frame;
        this.events = options.events;
        (window as any).__watchnestMockPlayer = this;
        window.setTimeout(() => this.events.onReady({ target: this }), 0);
      }
      getIframe() {
        return this.frame;
      }
      getVideoData() {
        this.identityReads++;
        return this.identityReads === 1
          ? {}
          : { video_id: this.frame.src.split("/embed/")[1]?.split("?")[0] };
      }
      getVideoUrl() {
        return this.identityReads === 1
          ? ""
          : `https://www.youtube.com/watch?v=${this.frame.src.split("/embed/")[1]?.split("?")[0]}`;
      }
      playVideo() {
        this.events.onStateChange({ target: this, data: 3 });
        this.events.onStateChange({ target: this, data: 1 });
      }
      pauseVideo() {}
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
      destroy() {}
    }
    (window as any).YT = { Player: MockPlayer };
  });
  await fixture(page, "child");
  await page.route("https://www.youtube-nocookie.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "" }),
  );
  const video = dashboard.videos[0];
  await page.goto(`/watch/player/${video.id}`);
  await expect(page.locator(`iframe[title="${video.title}"]`)).toBeVisible();
  await page.evaluate(() => (window as any).__watchnestMockPlayer.playVideo());
  await expect(
    page.getByRole("heading", { name: "That video isn’t in your library" }),
  ).toHaveCount(0);
});

test("synthetic UI: permanently unreadable player identity fails closed", async ({
  page,
}) => {
  await page.addInitScript(() => {
    class MockPlayer {
      frame: HTMLIFrameElement;
      events: any;
      constructor(frame: HTMLIFrameElement, options: any) {
        this.frame = frame;
        this.events = options.events;
        (window as any).__watchnestMockPlayer = this;
        window.setTimeout(() => this.events.onReady({ target: this }), 0);
      }
      getIframe() { return this.frame; }
      getVideoData() { return {}; }
      getVideoUrl() { return ""; }
      playVideo() { this.events.onStateChange({ target: this, data: 1 }); }
      pauseVideo() {}
      setVolume() {}
      getCurrentTime() { return 0; }
      getDuration() { return 180; }
      getPlayerState() { return 1; }
      destroy() { this.frame.remove(); }
    }
    (window as any).YT = { Player: MockPlayer };
  });
  await fixture(page, "child");
  await page.route("https://www.youtube-nocookie.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "" }),
  );
  const video = dashboard.videos[0];
  await page.goto(`/watch/player/${video.id}`);
  await expect(page.locator(`iframe[title="${video.title}"]`)).toBeVisible();
  await page.evaluate(() => (window as any).__watchnestMockPlayer.playVideo());
  await expect(
    page.getByRole("heading", { name: "That video isn’t in your library" }),
  ).toBeVisible({ timeout: 5000 });
  await expect(page.locator(`iframe[title="${video.title}"]`)).toHaveCount(0);
});

test("synthetic UI: mobile share text auto-resolves and retains a manual fallback", async ({
  page,
}) => {
  await fixture(page, "parent");
  let lookups = 0;
  await page.route("**/api/parent/videos/lookup", async (route) => {
    lookups++;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ videos: dashboard.videos, errors: [] }),
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/parent/add-video");
  await page.getByRole("button", { name: "Paste video links", exact: true }).click();
  const links = page.getByLabel("Paste one YouTube video link per line");
  await links.fill(
    "Shared from my phone https://youtu.be/dQw4w9WgXcQ?si=mobile",
  );
  await page.getByRole("button", { name: "Load videos" }).click();
  await expect(
    page.getByRole("heading", { name: "Build a paper rocket" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Load videos" })).toBeVisible();
  await page.waitForTimeout(550);
  expect(lookups).toBe(1);
});

test("synthetic UI: mobile URL fallback retries the same link after an automatic lookup failure", async ({
  page,
}) => {
  await fixture(page, "parent");
  let lookups = 0;
  await page.route("**/api/parent/videos/lookup", async (route) => {
    lookups++;
    await route.fulfill({
      status: lookups === 1 ? 503 : 200,
      contentType: "application/json",
      body: JSON.stringify(
        lookups === 1
          ? { error: "YouTube is temporarily unavailable." }
          : { videos: dashboard.videos, errors: [] },
      ),
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/parent/add-video");
  await page.getByRole("button", { name: "Paste video links", exact: true }).click();
  const links = page.getByLabel("Paste one YouTube video link per line");
  await links.fill("https://youtu.be/dQw4w9WgXcQ");
  await expect(page.getByText("YouTube is temporarily unavailable.")).toBeVisible();
  await page.getByRole("button", { name: "Load videos" }).click();
  await expect(
    page.getByRole("heading", { name: "Build a paper rocket" }),
  ).toBeVisible();
  expect(lookups).toBe(2);
});

test("synthetic UI: mobile channel selection immediately loads individual videos", async ({
  page,
}) => {
  await fixture(page, "parent");
  let sourceRequests = 0;
  await page.route("**/api/parent/videos/search**", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("source")) {
      sourceRequests++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ videos: dashboard.videos, nextPageToken: null }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: [
          {
            id: "channel-1",
            type: "channel",
            title: "Little Makers",
            description: "",
            thumbnail_url: "",
            channel_title: "Little Makers",
          },
        ],
        nextPageToken: null,
      }),
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/parent/add-video");
  await page.getByRole("button", { name: "Channels" }).click();
  await page.getByRole("searchbox", { name: "Search" }).fill("makers");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByRole("button", { name: "Browse videos" }).click();
  await expect(
    page.getByRole("heading", { name: "Build a paper rocket" }),
  ).toBeVisible();
  expect(sourceRequests).toBe(1);
});

test("synthetic UI: mobile playlist selection immediately loads individual videos", async ({
  page,
}) => {
  await fixture(page, "parent");
  let sourceRequests = 0;
  await page.route("**/api/parent/videos/search**", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("source")) {
      sourceRequests++;
      expect(url.searchParams.get("type")).toBe("playlist");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ videos: dashboard.videos, nextPageToken: null }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: [
          {
            id: "playlist-1",
            type: "playlist",
            title: "Weekend projects",
            description: "",
            thumbnail_url: "",
            channel_title: "Little Makers",
          },
        ],
        nextPageToken: null,
      }),
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/parent/add-video");
  await page.getByRole("button", { name: "Playlists" }).click();
  await page.getByRole("searchbox", { name: "Search" }).fill("projects");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByRole("button", { name: "Browse videos" }).click();
  await expect(
    page.getByRole("heading", { name: "Build a paper rocket" }),
  ).toBeVisible();
  expect(sourceRequests).toBe(1);
});

test("synthetic UI: Parent Library offers an obvious playback preview", async ({
  page,
}) => {
  await fixture(page, "parent");
  await page.route("https://www.youtube-nocookie.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "" }),
  );
  await page.goto("/parent/library");
  const previewButton = page.getByRole("button", { name: "Preview" }).first();
  await previewButton.click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Build a paper rocket" }),
  ).toBeVisible();
  await expect(
    dialog.locator('iframe[title="Build a paper rocket"]'),
  ).toBeVisible();
  await expect(
    dialog.getByText(/Child access still follows.*Who can watch/),
  ).toBeVisible();
  await expect(
    dialog.getByText(/Press Play and confirm the approved video still starts/),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Close preview" }).click();
  await expect(previewButton).toBeFocused();
});

test("synthetic UI: dashboard reports workflow and suppresses supplied viewing analytics", async ({
  page,
}) => {
  await fixture(page, "parent");
  const analyticsOnlyTitle = "Synthetic analytics-only title must not be shown";
  await page.route("**/api/parent/dashboard", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ ...dashboard, analytics: { ...dashboard.analytics, popular: [{ title: analyticsOnlyTitle, seconds: 1200 }] } }),
  }));
  // Fixture contains fake eligible watch time, recent videos and popularity data.
  // None may become a parent-facing YouTube engagement report.
  await page.goto("/parent/dashboard");
  await expect(
    page.locator("article").filter({ has: page.getByRole("heading", { name: "Ari", exact: true }) }),
  ).toContainText("3 approved videos");
  await expect(
    page.getByRole("heading", { name: "Their libraries", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/assignments/i)).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Eligible viewing insights" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("heading", {
      name: /Most watched|Recent.*viewing|viewing this week/i,
    }),
  ).toHaveCount(0);
  await expect(page.getByRole("meter")).toHaveCount(0);
  await expect(
    page.getByText(/^(Eligible watch time|Watched today|Last 7 days)/),
  ).toHaveCount(0);
  await expect(
    page.getByText(analyticsOnlyTitle, { exact: true }),
  ).toHaveCount(0);
});

test("synthetic UI: a child finds approved videos in a 240-item library", async ({ page }) => {
  await fixture(page, "child");
  const manyVideos = Array.from({ length: 240 }, (_, index) => ({
    ...dashboard.videos[index % dashboard.videos.length],
    id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    title: index === 173 ? "The hidden otter drawing lesson" : `Everyday video ${String(240 - index).padStart(3, "0")}`,
    favorite: index === 173 || index === 7,
    progress: undefined,
    added_at: new Date(Date.UTC(2026, 8, 30, 0, index)).toISOString(),
  }));
  await page.route("**/api/child/library", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ profile: dashboard.profiles[1], videos: manyVideos, collections: [] }) }));
  await page.goto("/watch/home");
  await page.getByRole("button", { name: "Library", exact: true }).click();
  const search = page.getByPlaceholder("Search your library");
  await search.fill("hidden otter");
  await expect(page.getByRole("link", { name: "Play The hidden otter drawing lesson", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Play / })).toHaveCount(1);
  await search.fill("");
  await page.getByRole("button", { name: "Favorites", exact: true }).click();
  await expect(page.getByRole("link", { name: /^Play / })).toHaveCount(2);
  await page.getByLabel("Sort videos").selectOption("title");
  await expect(page.getByRole("link", { name: /^Play / }).first()).toHaveAttribute("aria-label", "Play Everyday video 233");
  await page.getByRole("button", { name: "All videos", exact: true }).click();
  await expect(page.getByRole("link", { name: /^Play / })).toHaveCount(240);
  await expect(page.getByRole("link", { name: /^Play / }).first()).toHaveAttribute("aria-label", "Play Everyday video 001");
  // Only approved-library data is searched: discovery/player providers remain absent.
  await expect(page.locator("iframe")).toHaveCount(0);
});

test("synthetic UI: intermediate widths keep parent tools and child browsing within reach", async ({ page }) => {
  await fixture(page, "parent");
  const runtimeErrors: string[] = [];
  page.on("pageerror", error => runtimeErrors.push(error.message));
  page.on("console", message => { if (message.type() === "error") runtimeErrors.push(message.text()); });
  const assertWithinViewport = async () => {
    await expect(page.locator("main h1")).toBeVisible();
    const clipping = await page.evaluate(() => {
      const elements = Array.from(document.querySelectorAll("main button,main input:not([type=hidden]),main select,main textarea"));
      return {
        documentOverflow: document.documentElement.scrollWidth > innerWidth + 1,
        clippedControls: elements.filter(element => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && (rect.left < -1 || rect.right > innerWidth + 1);
        }).map(element => element.getAttribute("aria-label") || element.textContent?.trim() || element.tagName),
      };
    });
    expect(clipping).toEqual({ documentOverflow: false, clippedControls: [] });
  };
  for (const width of [360, 412, 520, 640, 820, 900, 1180, 1280]) {
    await page.setViewportSize({ width, height: width < 520 ? 915 : 820 });
    for (const route of ["/parent/add-video", "/parent/controls"]) {
      await page.goto(route);
      await expect(page.getByRole("heading", { level: 1, name: route === "/parent/controls" ? "Time controls" : "Add videos", exact: true })).toBeVisible();
      if (route === "/parent/controls") await expect(page.getByRole("heading", { name: "Miri", exact: true })).toBeVisible();
      await assertWithinViewport();
    }
  }
  await page.unroute("**/api/**");
  await fixture(page, "child");
  for (const width of [360, 412, 520, 640, 820, 900, 1180, 1280]) {
    await page.setViewportSize({ width, height: width < 520 ? 915 : 820 });
    await page.goto("/watch/home");
    await page.getByRole("button", { name: "Library", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Your library", exact: true })).toBeVisible();
    await assertWithinViewport();
  }
  expect(runtimeErrors).toEqual([]);
});

test("synthetic UI: password visibility and recovery work with a keyboard", async ({ page }) => {
  await page.route("**/api/auth/parent", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ message: "If this address has an account, a reset link is on its way." }) }));
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill("synthetic@example.test");
  const password = page.getByLabel("Password", { exact: true });
  await password.fill("synthetic-not-a-real-password");
  await expect(password).toHaveAttribute("type", "password");
  await password.focus();
  await page.keyboard.press("Tab");
  const toggle = page.getByRole("button", { name: "Show password", exact: true });
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(password).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "Hide password", exact: true }).press("Enter");
  await expect(password).toHaveAttribute("type", "password");
  await page.getByRole("button", { name: "Forgot password?", exact: true }).press("Enter");
  await expect(page.getByRole("heading", { name: "Reset your password", exact: true })).toBeVisible();
  await expect(password).toHaveCount(0);
  await expect(page.getByLabel("Email", { exact: true })).toHaveValue("synthetic@example.test");
  await page.getByRole("button", { name: "Send reset link", exact: true }).press("Enter");
  await expect(page.getByText("If this address has an account, a reset link is on its way.")).toBeVisible();
  await page.getByRole("button", { name: "Back to sign in", exact: true }).press("Enter");
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
});


test("synthetic UI: phone parent actions and collection choices remain touchable", async ({ page }) => {
  await fixture(page, "parent");
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/parent/collections");
    const header = page.locator("header.topbar");
    for (const control of [header.getByRole("link", { name: "Add videos", exact: true }), header.getByRole("button", { name: "Switch profile", exact: true })]) {
      const bounds = await control.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.width).toBeGreaterThanOrEqual(44);
      expect(bounds!.height).toBeGreaterThanOrEqual(44);
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    }
    const option = page.locator("label").filter({ hasText: dashboard.videos[0].title });
    await expect(option).toHaveCount(1);
    const labelBounds = await option.boundingBox();
    const titleBounds = await option.getByText(dashboard.videos[0].title, { exact: true }).boundingBox();
    expect(labelBounds).not.toBeNull();
    expect(titleBounds).not.toBeNull();
    expect(titleBounds!.y).toBeGreaterThanOrEqual(labelBounds!.y);
    expect(titleBounds!.y + titleBounds!.height).toBeLessThanOrEqual(labelBounds!.y + labelBounds!.height + 1);
    await option.click();
    await expect(option.getByRole("checkbox")).toBeChecked();
  }
});


test("synthetic UI: collection search expands to approved library without requesting again", async ({ page }, info) => {
  test.setTimeout(60000);
  for (const viewport of [{width:390,height:844},{width:768,height:1024},{width:1024,height:768},{width:1440,height:1000}]) {
  await page.setViewportSize(viewport);
  const changes = await fixture(page, "child");
  await page.goto("/watch/home");
  await page.getByRole("button", { name: "Library", exact: true }).click();
  await page.getByRole("button", { name: /Little Makers/ }).click();
  const search = page.getByRole("searchbox", { name: "Search this collection", exact: true });
  await search.fill("piano");
  await expect(page.getByRole("heading", { name: "Nothing found", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /Ask Parent for/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Search all videos", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search your library", exact: true })).toHaveValue("piano");
  await expect(page.getByRole("link", { name: "Play A gentle piano lesson", exact: true })).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);
  expect(changes.some(change => change.path === "/api/child/requests")).toBe(false);
  await page.getByRole("button", { name: "Favorites", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search Favorites", exact: true })).toHaveValue("piano");
  await expect(page.getByRole("button", { name: "Search all videos", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath(`scoped-favorites-${viewport.width}.png`), fullPage: true });
  await page.getByRole("button", { name: "Hidden", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search hidden videos", exact: true })).toHaveValue("piano");
  await expect(page.getByRole("button", { name: "Search all videos", exact: true })).toBeVisible();
  expect(changes.some(change => change.path === "/api/child/requests")).toBe(false);
  await page.screenshot({ path: info.outputPath(`scoped-hidden-${viewport.width}.png`), fullPage: true });
  }
});

test("synthetic UI: initial child choices are visible and Simple controls stay secondary", async ({ page }, info) => {
  for (const mode of ["standard", "simple"] as const) {
    await page.unroute("**/api/**");
    await fixture(page, "child", mode);
    for (const viewport of [{width:360,height:800},{width:390,height:844},{width:768,height:1024},{width:1024,height:768}]) {
      await page.setViewportSize(viewport);
      await page.goto("/watch/home");
      const title = page.locator(".child-video-card h3").first();
      await expect(title).toBeVisible();
      const content = await page.evaluate(() => {
        const link = document.querySelector(".child-video-card > a")!.getBoundingClientRect();
        const title = document.querySelector(".child-video-card h3")!.getBoundingClientRect();
        const navigation = document.querySelector(".child-nav")!.getBoundingClientRect();
        const limit = innerWidth <= 700 ? navigation.top : innerHeight;
        return { artworkTop: link.top, titleBottom: title.bottom, limit };
      });
      console.log("CONTENT_REACH", JSON.stringify({mode,viewport,...content}));
      await page.screenshot({path:info.outputPath(`${mode}-${viewport.width}.png`),fullPage:false});
      expect(content.artworkTop).toBeGreaterThanOrEqual(0);
      expect(content.titleBottom).toBeLessThan(content.limit - 6);
      if (mode === "simple") {
        await expect(page.getByRole("button", {name:"Hidden",exact:true})).toBeHidden();
        await expect(page.getByRole("combobox", {name:"Sort videos",exact:true})).toBeHidden();
        await page.locator("summary").filter({hasText:"More"}).click();
        await expect(page.getByRole("button", {name:"Hidden",exact:true})).toBeVisible();
        await expect(page.getByRole("combobox", {name:"Sort videos",exact:true})).toBeVisible();
      } else {
        await expect(page.getByRole("combobox", {name:"Sort videos",exact:true})).toBeVisible();
      }
    }
  }
});

test("synthetic UI: many Collections remain keyboard reachable without pushing videos away", async ({ page }, info) => {
  await fixture(page, "child");
  const collections = Array.from({length:20},(_,index)=>({...dashboard.collections[0],id:`collection-${index}`,title:`Collection ${index+1}`}));
  await page.route("**/api/child/library", route=>route.fulfill({json:{profile:dashboard.profiles[1],videos:dashboard.videos,collections}}));
  for (const viewport of [{width:360,height:800},{width:390,height:844},{width:768,height:1024},{width:1024,height:768}]) {
    await page.setViewportSize(viewport);
    await page.goto("/watch/home");
    const shelf=page.getByRole("group",{name:"Collections",exact:true});
    await expect(shelf.getByRole("button")).toHaveCount(20);
    const buttons=shelf.getByRole("button");
    const assertFullyVisible=async(index:number)=>{
      const button=buttons.nth(index);
      await expect(button).toBeFocused();
      await expect.poll(async()=>{
        const [item,container]=await Promise.all([button.boundingBox(),shelf.boundingBox()]);
        return !!item && !!container && item.x>=container.x-1 && item.x+item.width<=container.x+container.width+1;
      }).toBe(true);
    };
    await buttons.first().focus();
    for(let index=1;index<20;index++) await page.keyboard.press("Tab");
    await assertFullyVisible(19);
    for(let index=0;index<10;index++) await page.keyboard.press("Shift+Tab");
    await assertFullyVisible(9);
    for(let index=0;index<10;index++) await page.keyboard.press("Tab");
    await assertFullyVisible(19);
    await page.screenshot({path:info.outputPath(`focused-collection20-${viewport.width}.png`),fullPage:false});
    await buttons.last().press("Enter");
    await expect(page.getByRole("heading",{name:"Collection 20",exact:true})).toBeVisible();
    await expect(page.locator("iframe")).toHaveCount(0);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  }
});
