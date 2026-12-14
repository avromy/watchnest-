import { expect, test } from "@playwright/test";
import { dashboard, fixture, profiles, videos } from "./fixtures";

for (const [width, height] of [
  [390, 844],
  [820, 1180],
]) {
  test(`From and End session on ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    const mutations = await fixture(page, "parent");
    const [first, second, third, fourth] = profiles;
    const topic = dashboard.requests[0];
    const video = {
      ...topic,
      id: "30000000-0000-4000-8000-000000000002",
      profile_id: first.id,
      display_name: "Old nickname",
      kind: "video",
      youtube_video_id: videos[0].youtube_video_id,
      video_title: videos[0].title,
    };
    await page.route("**/api/parent/dashboard", (route) =>
      route.fulfill({
        json: {
          ...dashboard,
          profiles: [
            second,
            { ...first, display_name: second.display_name },
            third,
            fourth,
          ],
          requests: [
            topic,
            video,
            {
              ...topic,
              id: "closed",
              status: "resolved",
              profile_id: fourth.id,
            },
          ],
        },
      }),
    );
    await page.goto("/parent/inbox");
    const from = page.getByRole("combobox", { name: "From", exact: true });
    await expect(from).toHaveValue("");
    await expect(from.locator("option")).toHaveText([
      "All children (2)",
      "Ari · 2 (1)",
      "Ari · 1 (1)",
      "Benny (0)",
      "Eli (0)",
    ]);
    const panel = page.locator("section.panel").filter({ has: from });
    const rows = panel.getByRole("article");
    await expect(rows).toHaveCount(2);
    await from.selectOption(first.id);
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("Ari · 1 · video");
    await expect(rows).toContainText(video.video_title);
    await expect(
      rows.getByRole("button", { name: "Approve", exact: true }),
    ).toBeVisible();
    await from.selectOption(second.id);
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("Ari · 2 · topic");
    await expect(rows).toContainText(topic.message);
    await expect(
      rows.getByRole("link", { name: "Find a video" }),
    ).toBeVisible();
    expect((await from.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await page.screenshot({ path: info.outputPath(`from-${width}.png`) });
    await from.selectOption(fourth.id);
    await expect(rows).toHaveCount(0);
    await expect(panel).toContainText("No pending requests from this child");
    await from.selectOption("");
    await expect(rows).toHaveCount(2);
    await from.selectOption(second.id);
    await rows.getByRole("button", { name: "Not now" }).click();
    await expect
      .poll(() =>
        mutations
          .filter((m) => m.path === "/api/parent/requests")
          .map((m) => m.body),
      )
      .toEqual([{ id: topic.id, status: "dismissed" }]);
    await page.goto("/parent/controls");
    const end = page
      .getByRole("button", { name: "End session", exact: true })
      .first();
    await expect(end).toBeEnabled();
    await expect(end).toHaveAccessibleDescription("Ari");
    expect((await end.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: info.outputPath(`end-${width}.png`) });
  });
}
