import assert from "node:assert/strict";
import { randomBytes, randomInt } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import { browserRuntime } from "../browser-runtime.mjs";

const connection = JSON.parse(readFileSync(process.argv[2], "utf8"));
unlinkSync(process.argv[2]);
const api = new URL(connection.API_URL);
const db = new URL(connection.DB_URL);
const mail = new URL(connection.MAILPIT_URL ?? connection.INBUCKET_URL);
for (const url of [api, db, mail]) {
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname), "Expected runner-local services");
}
assert.equal(db.port, "54322");
assert.ok(connection.SERVICE_ROLE_KEY && connection.ANON_KEY);
const origin = "http://localhost:3000";
const email = "watchnest-qa@example.test";
const password = randomBytes(24).toString("base64url");
const pin = String(randomInt(1000, 10000));
const appEnv = {
  ...process.env, FOUNDER_EMAIL: email, NEXT_PUBLIC_APP_URL: origin,
  NEXT_PUBLIC_SUPABASE_URL: api.origin, NEXT_PUBLIC_SUPABASE_ANON_KEY: connection.ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY: connection.SERVICE_ROLE_KEY, YOUTUBE_API_KEY: "",
};

function sql(statement) {
  return execFileSync("psql", ["-X", "-Atq", "-v", "ON_ERROR_STOP=1", "-c", statement], {
    env: { PATH: process.env.PATH, PGHOST: db.hostname, PGPORT: db.port,
      PGDATABASE: db.pathname.slice(1), PGUSER: db.username, PGPASSWORD: db.password },
    encoding: "utf8",
  }).trim();
}
assert.equal(sql("select count(*) from auth.users"), "0");
assert.equal(sql("select count(*) from public.parents"), "0");
assert.equal(sql("select count(*) from public.profiles"), "0");
assert.equal(sql("select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and not c.relrowsecurity"), "0");
assert.equal(sql("select has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute') from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname='wn_admit_device_child_session'"), "f");
console.log("PASS fresh synthetic database, RLS and admission grants");

execFileSync("npm", ["run", "build"], { env: appEnv, stdio: "inherit" });
let app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "localhost"], {
  env: appEnv, stdio: "ignore",
});
async function readVerificationEmail(previousId) {
  let message;
  await expect.poll(async () => {
    const inbox = await fetch(new URL("/api/v1/messages", mail)).then(r => r.json());
    message = inbox.messages.find(m => m.To?.some(t => t.Address === email) && m.ID !== previousId);
    return Boolean(message);
  }, { timeout: 15000 }).toBe(true);
  const body = await fetch(new URL("/api/v1/message/" + encodeURIComponent(message.ID), mail)).then(r => r.json());
  const verify = (body.Text ?? "").match(/https?:\/\/[^\s<>]+\/auth\/v1\/verify\?[^\s<>]+/)?.[0]
    ?? body.HTML?.match(/href="([^"]+\/auth\/v1\/verify\?[^"]+)"/)?.[1]?.replaceAll("&amp;", "&");
  assert.ok(verify, "missing local confirmation link");
  const url = new URL(verify);
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.port === api.port);
  return { url, messageId: message.ID };
}

let browser;
try {
  await expect.poll(async () => fetch(origin + "/login").then(r => r.status).catch(() => 0), { timeout: 45000 }).toBe(200);
  const signup = await fetch(origin + "/api/auth/parent", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ action: "signup", email, password }),
  });
  assert.equal(signup.status, 200, "ordinary signup");
  const { url, messageId } = await readVerificationEmail();
  const confirmation = await fetch(url, { redirect: "manual" });
  assert.ok([302, 303].includes(confirmation.status), "confirmation response");
  browser = await chromium.launch({ executablePath: await browserRuntime(), args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 820, height: 1180 } });
  // Intercept only external requests. Local recovery links carry a browser-only
  // fragment that must survive ordinary navigation without any request rewrite.
  await page.route(url => url.origin !== origin, route => route.abort());
  async function call(path, method = "GET", data, device = page) {
    const res = await device.request.fetch(origin + "/api/" + path, {
      method, data, headers: { Origin: origin }, maxRedirects: 0,
    });
    assert.ok(res.ok(), method + " " + path.split("?")[0] + " returned " + res.status());
    return res.json();
  }
  await page.goto(origin + "/login?parent=1");
  await page.getByLabel("Email", {exact:true}).fill(email);
  await page.getByLabel("Password", {exact:true}).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL("**/parent/settings");
  await page.reload();
  assert.equal((await call("session")).role, "parent");
  assert.equal((await call("parent/settings")).safe_playback_enabled, true);
  await call("parent/settings", "PATCH", { parent_pin: pin });
  for (const display_name of ["QA Reader", "QA Artist"]) {
    await call("parent/profiles", "POST", { display_name });
  }
  const { profiles } = await call("parent/profiles");
  const reader = profiles.find(p => p.display_name === "QA Reader").id;
  const artist = profiles.find(p => p.display_name === "QA Artist").id;
  console.log("PASS confirmed synthetic Parent sign-in, reload, enrolled device, PIN setup");
  // Fixture only. The runner-local SQL connection was verified empty before signup.
  sql("insert into public.child_requests (parent_id,profile_id,kind,message,youtube_video_id,video_title) select parent_id,id,'video','QA preview','QApreview01','Synthetic preview' from public.profiles where display_name='QA Reader'");
  await page.goto(origin + "/parent/inbox");
  const preview = page.getByText("Preview", { exact: true });
  await preview.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.locator("iframe")).toHaveAttribute("src", /youtube-nocookie\.com\/embed\/QApreview01/);
  await page.getByRole("button", {name:"Close preview"}).click();
  await expect(preview).toBeFocused();
  assert.equal(sql("select count(*) from public.family_videos"), "0");
  console.log("PASS ordinary inbox Preview and focus return, zero approved videos");
  // Wait for real expiry. Parent refresh must work before a device changes roles.
  await delay(125000);
  assert.equal((await call("session")).role, "parent");
  await call("parent/session-status");
  console.log("PASS ordinary Parent refresh after local 120-second token lifetime");
  const timer = (profile_id, action, duration_minutes) => call("parent/session-timer", "POST", { profile_id, action, duration_minutes });
  await timer(reader, "start", 37);
  await timer(reader, "end");
  await timer(artist, "daily", 7);
  const status = (await call("parent/session-status")).profiles.find(p => p.id === artist).access;
  assert.equal(status.dailyAllowanceMinutes, 7);
  assert.equal(status.dailyStarted, false);
  assert.equal(new Intl.DateTimeFormat("en-US", { hour:"2-digit", minute:"2-digit", hourCycle:"h23", timeZone:"America/New_York" }).format(new Date(status.resetAt)), "07:00");
  assert.equal((await call("parent/profile-access?profileId=" + reader)).pin.required, false);
  await call("parent/view-as-child", "POST", {profile_id: reader, recovery:true});
  for (let attempt = 0; attempt < 6; attempt++) {
    await call("auth/profile-exit", "POST", {});
    await call("auth/child", "POST", {profileId: reader});
    assert.equal((await call("child/session-access")).session_access.allowed, false);
  }
  assert.equal(sql("select count(*) from public.audit_events where action='parent_profile_recovery_requested'"), "1");
  console.log("PASS recovery audited, six ordinary PIN-free returns, stopped child remained blocked");
  await call("auth/profile-exit", "POST", {});
  await page.goto(origin + "/watch");
  await page.getByRole("button", {name:/QA Artist.*Open my library/}).click();
  await expect(page.getByRole("dialog")).toContainText("hand over this device");
  await page.getByLabel("4-digit PIN", {exact:true}).fill(pin);
  await page.waitForURL("**/watch/home");
  assert.equal((await call("session")).profile.id, artist);
  const active = (await call("child/session-access")).session_access;
  assert.equal(active.mode, "daily");
  assert.equal(active.allowed, true);
  assert.equal(active.dailyStarted, true);
  // The second browser context represents another enrolled device. It never shares cookies.
  const remote = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await call("auth/parent", "POST", {action:"login", email, password}, remote);
  assert.equal((await call("session", "GET", undefined, remote)).role, "parent");
  const remoteControl = (action, minutes) => call("parent/session-timer", "POST", {
    profile_id: artist, action, duration_minutes: minutes,
  }, remote);
  const childAccess = async () => (await call("child/session-access")).session_access;

  // All changes below use ordinary Parent routes against this runner's synthetic family.
  async function removeLimit(expectedMode, expectedState) {
    const before = await childAccess();
    assert.equal(before.mode, expectedMode);
    assert.equal(before.state, expectedState);
    await remoteControl("disable");
    await page.reload();
    const after = await childAccess();
    assert.equal(after.allowed, true);
    assert.equal(after.state, "unlimited");
    assert.equal(after.mode, "once");
    assert.equal(after.dailyAllowanceMinutes, null);
    assert.equal(after.resetAt, null);
    assert.equal(after.expiresAt, null);
    assert.ok(after.revision > before.revision);
    return after;
  }

  await removeLimit("daily", "active");
  await remoteControl("start", 5);
  await removeLimit("once", "active");
  await remoteControl("start", 10);
  await remoteControl("pause");
  await removeLimit("once", "paused");

  for (const mode of ["once", "daily"]) {
    await remoteControl(mode === "daily" ? "daily" : "start", 1);
    let started = await childAccess();
    if (mode === "daily") {
      // A real 7 AM reset can legitimately renew a one-minute test in progress.
      const untilReset = Date.parse(started.resetAt) - Date.parse(started.serverNow);
      if (untilReset <= 65_000) {
        await delay(untilReset + 1000);
        started = await childAccess();
      }
    }
    assert.equal(started.state, "active");
    const timeLeft = Date.parse(started.expiresAt) - Date.parse(started.serverNow);
    assert.ok(timeLeft > 0 && timeLeft <= 60_000);
    await delay(timeLeft + 1000);
    await removeLimit(mode, "expired");
  }

  await remoteControl("daily", 5);
  assert.equal((await childAccess()).state, "active");
  await remoteControl("end");
  assert.equal((await childAccess()).allowed, false);
  await remoteControl("disable");
  await page.reload();
  await expect(page.getByText(/Time.s up for now/i)).toBeVisible();
  const stopped = await childAccess();
  assert.equal(stopped.parentBlocked, true);
  assert.equal(stopped.limitDisabled, true);
  assert.equal(stopped.allowed, false);
  await page.context().setOffline(true);
  try {
    await remoteControl("resume");
  } finally {
    await page.context().setOffline(false);
  }
  await expect(page.getByText(/Time.s up for now/i)).toBeHidden({timeout: 20_000});
  assert.equal((await childAccess()).state, "unlimited");
  console.log("PASS timer removal without adding minutes, exhausted daily and one-time windows, explicit stop and authorized release on reconnect");
  await call("auth/logout", "POST", {}, remote);
  assert.equal((await call("session", "GET", undefined, remote)).role, null);
  await remote.close();
  console.log("PASS second-device End now, child denied after reload");
  await call("auth/parent-mode", "POST", {pin});
  assert.equal((await call("session")).role, "parent");
  await call("auth/logout", "POST", {});
  assert.equal((await call("session")).role, null);
  console.log("PASS authorized sibling handoff, Daily at entry, Parent PIN return and sign-out");
  await page.goto(origin + "/login");
  await page.getByRole("button", { name: "Forgot password?" }).click();
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByRole("button", { name: "Send reset link" }).click();
  await expect(page.getByText("Check your email for account recovery.")).toBeVisible();
  const recovery = await readVerificationEmail(messageId);
  const redirect = await fetch(recovery.url, { redirect: "manual" });
  assert.ok([302, 303].includes(redirect.status));
  const landing = new URL(redirect.headers.get("location"));
  assert.ok(landing.origin === origin && landing.pathname === "/login/reset");
  const fragment = new URLSearchParams(landing.hash.slice(1));
  const form = fragment.get("type") === "recovery" ? "implicit" : landing.searchParams.has("token_hash") ? "hashed" : "unknown";
  const refreshLength = fragment.get("refresh_token")?.length;
  console.log("CHECK recovery redirect " + form + " " + (refreshLength === 12 ? "legacy" : refreshLength ? "other" : "absent"));
  page.on("response", response => {
    if (response.url() === origin + "/api/auth/callback") console.log("CHECK recovery callback " + response.status());
  });
  await page.goto(landing.href);
  const replacement = randomBytes(24).toString("base64url");
  await page.getByLabel("New password", { exact: true }).fill(replacement);
  await page.getByLabel("Confirm new password").fill(replacement);
  await page.getByRole("button", { name: "Save password" }).click();
  await page.waitForURL("**/parent/dashboard");
  await call("auth/logout", "POST", {});
  await call("auth/parent", "POST", { action: "login", email, password: replacement });
  assert.equal((await call("session")).role, "parent");
  await call("auth/logout", "POST", {});
  console.log("PASS verified recovery email, replacement password and new sign-in");
  // Reuse only this runner-local disposable database. Restart the same app
  // with shared mode enabled; the production and ordinary test defaults stay off.
  const stoppedApp = once(app, "exit");
  app.kill("SIGTERM");
  await stoppedApp;
  app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "localhost"], {
    env: { ...appEnv, WATCHNEST_SHARED_IPAD: "1" }, stdio: "ignore",
  });
  await expect.poll(async () => fetch(origin + "/login").then(r => r.status).catch(() => 0), { timeout: 45000 }).toBe(200);
  await call("auth/parent", "POST", {action:"login", email, password:replacement});
  for (const display_name of ["QA Shared A", "QA Shared B", "QA Shared C"]) {
    await call("parent/profiles", "POST", {display_name});
  }
  const sharedProfiles = (await call("parent/profiles")).profiles;
  const [a,b,c] = ["QA Shared A", "QA Shared B", "QA Shared C"].map(name => sharedProfiles.find(p => p.display_name === name).id);
  const statusFor = async id => (await call("parent/session-status")).profiles.find(p => p.id === id).access;
  const command = async (id, action, minutes, revision = undefined) => {
    const expected_revision = revision ?? (await statusFor(id)).revision;
    return page.request.post(origin + "/api/parent/session-timer", {
      headers:{Origin:origin}, data:{profile_id:id, action, duration_minutes:minutes, expected_revision},
    });
  };
  const change = async (id, action, minutes) => {
    const response = await command(id, action, minutes);
    assert.equal(response.status(), 200, "shared command " + action);
  };
  const shared = await browser.newPage({viewport:{width:820,height:1180}});
  const other = await browser.newPage({viewport:{width:820,height:1180}});
  for (const target of [shared,other]) {
    await target.route(req => req.origin !== origin, route => route.abort());
    await call("auth/parent", "POST", {action:"login", email, password:replacement}, target);
  }
  const enter = (target,id,parentPin) => call("auth/child","POST",{profileId:id,parentPin},target);
  const gate = target => call("viewing-window","GET",undefined,target);
  const denyChild = async target => {
    const response = await target.request.get(origin + "/api/child/library");
    assert.ok([401,403].includes(response.status()), "blocked child library");
  };
  await enter(shared,a,pin);
  await enter(other,c,pin);
  await change(a,"start",12);
  const beforeSwitch = await gate(shared);
  assert.equal(beforeSwitch.allowed,true);
  assert.ok(beforeSwitch.expiresAt);
  // Copy pre-switch cookies only inside this isolated browser to model a stale tab/token.
  const stale = await browser.newContext({storageState:await shared.context().storageState()});
  const wrongParent = await shared.request.get(origin + "/api/parent/session-status");
  assert.equal(wrongParent.status(),401);
  await enter(shared,b);
  const afterSwitch = await gate(shared);
  assert.equal(afterSwitch.profileId,b);
  assert.equal(afterSwitch.expiresAt,beforeSwitch.expiresAt);
  assert.equal((await shared.request.get(origin + "/api/child/library")).status(),200);
  assert.equal((await stale.request.get(origin + "/api/child/library")).status(),401);
  await stale.close();
  assert.equal((await gate(other)).allowed,true);
  console.log("PASS shared admission carries deadline across free profile switch and rejects stale child token");
  const rev = (await statusFor(a)).revision;
  // Separate requests reach PostgreSQL via ordinary HTTP, using the same prior revision.
  const race = await Promise.all([command(a,"extend",10,rev),command(a,"extend",10,rev)]);
  assert.deepEqual(race.map(r=>r.status()).sort(),[200,409]);
  const extended = await gate(shared);
  assert.equal(Date.parse(extended.expiresAt)-Date.parse(beforeSwitch.expiresAt),600000);
  console.log("PASS shared concurrent ten-minute extension applies exactly once");
  await shared.goto(origin + "/watch/home");
  await expect(shared.getByRole("heading",{name:"Time’s up for now"})).toHaveCount(0);
  await change(a,"end");
  await expect(shared.getByRole("heading",{name:"Time’s up for now"})).toBeVisible({timeout:20000});
  assert.equal((await gate(shared)).allowed,false);
  await denyChild(shared);
  const stoppedRevision = (await statusFor(a)).revision;
  await expect.poll(async () => {
    const receipts = (await call("parent/session-status")).profiles.find(p=>p.id===a).devices;
    return receipts.some(d=>Number(d.timer_ack_revision)===stoppedRevision);
  }, {timeout:20000}).toBe(true);
  const deniedSwitch = await shared.request.post(origin + "/api/auth/child",{headers:{Origin:origin},data:{profileId:c}});
  assert.equal(deniedSwitch.status(),409);
  await shared.goto(origin + "/watch");
  await expect(shared.getByRole("heading",{name:"Time’s up for now"})).toBeVisible();
  assert.equal((await gate(other)).allowed,true);
  console.log("PASS shared remote end survives picker navigation and leaves separate device allowed");
  await change(a,"disable");
  assert.equal((await gate(shared)).allowed,false);
  await shared.context().setOffline(true);
  try { await change(a,"resume"); } finally { await shared.context().setOffline(false); }
  await expect(shared.getByRole("heading",{name:"Time’s up for now"})).toBeHidden({timeout:20000});
  assert.equal((await gate(shared)).allowed,true);
  console.log("PASS shared separate authorized restore after reconnect");
  // Verify the actual PostgreSQL function at the spring/fall DST boundaries.
  assert.equal(sql("select wn_nightly('2026-03-08 12:00:00+00') = '2026-03-09 03:59:00+00'::timestamptz"),"t");
  assert.equal(sql("select wn_nightly('2026-11-01 12:00:00+00') = '2026-11-02 04:59:00+00'::timestamptz"),"t");
  await change(b,"end");
  assert.equal((await gate(shared)).allowed,false);
  // Move only a freshly created synthetic stop record across its reset boundary.
  // This checks late reconciliation without advancing real server time.
  assert.match(b,/^[0-9a-f-]{36}$/);
  sql("update public.wn_temporary_limits set release_at=clock_timestamp()-interval '1 second' where profile_id='"+b+"'");
  assert.equal((await gate(shared)).allowed,true);
  console.log("PASS shared DST boundaries and synthetic late-reconnect stop release");
  await change(b,"start",1);
  const shortWindow = await gate(shared);
  assert.equal(shortWindow.allowed,true);
  const untilExpiry = Date.parse(shortWindow.expiresAt)-Date.parse(shortWindow.serverNow);
  assert.ok(untilExpiry>0 && untilExpiry<=60000);
  await delay(untilExpiry+1000);
  await expect(shared.getByRole("heading",{name:"Time’s up for now"})).toBeVisible({timeout:20000});
  await denyChild(shared);
  assert.equal((await gate(other)).allowed,true);
  console.log("PASS shared natural minute expiry and denied library");
  await call("auth/logout","POST",{},shared);
  assert.equal((await shared.request.get(origin + "/api/viewing-window")).status(),401);
  await call("auth/logout","POST",{},other);
  await call("auth/logout","POST",{});
  console.log("PASS shared device sign-out removes viewing-window access");

} finally {
  if (browser) await browser.close();
  app.kill("SIGTERM");
}
