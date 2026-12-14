import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const parent = "10000000-0000-4000-8000-000000000001";
const foreignParent = "10000000-0000-4000-8000-000000000002";
const child = "20000000-0000-4000-8000-000000000001";
const sibling = "20000000-0000-4000-8000-000000000002";
const foreign = "20000000-0000-4000-8000-000000000003";
const device = "30000000-0000-4000-8000-000000000001";
const otherDevice = "30000000-0000-4000-8000-000000000002";
const foreignDevice = "30000000-0000-4000-8000-000000000003";
let db: PGlite;
let token = 0;
const migration = () =>
  readFileSync(
    "supabase/migrations/20261119034107_device_profile_handoff.sql",
    "utf8",
  );

async function admit(
  options: {
    profile?: string;
    device?: string;
    parent?: string;
    authorized?: boolean;
    parentHash?: string | null;
    pinEnabled?: boolean;
    pinHash?: string | null;
    bypass?: boolean;
    expires?: string;
  } = {},
) {
  const r = await db.query<{ value: string | null }>(
    "select wn_shared_admit($1::uuid,$2::uuid,$3::uuid,$4::boolean,$5::text,$6::text,$7::timestamptz,$8::boolean,$9::text,$10::boolean) value",
    [
      options.device ?? device,
      options.parent ?? parent,
      options.profile ?? child,
      options.pinEnabled ?? false,
      options.pinHash ?? null,
      `test-token-${++token}`,
      options.expires ?? new Date(Date.now() + 3_600_000).toISOString(),
      options.authorized ?? false,
      options.parentHash === undefined ? "parent-hash" : options.parentHash,
      options.bypass ?? false,
    ],
  );
  return r.rows[0].value;
}

describe("shared iPad server authority", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create table parents(id uuid primary key,parent_pin_hash text,timezone text not null default 'America/New_York');
      create table profiles(id uuid primary key,parent_id uuid not null references parents(id),
        pin_enabled boolean not null default false,pin_hash text,archived_at timestamptz,
        session_duration_minutes smallint,session_expires_at timestamptz,unique(id,parent_id));
      create table household_devices(id uuid primary key,parent_id uuid not null references parents(id),
        expires_at timestamptz not null,revoked_at timestamptz);
      create table child_sessions(id uuid primary key default gen_random_uuid(),profile_id uuid not null references profiles(id),
        token_hash text not null unique,created_at timestamptz not null default now(),expires_at timestamptz not null,revoked_at timestamptz);
      insert into parents(id,parent_pin_hash) values('${parent}','parent-hash'),('${foreignParent}','foreign-hash');
      insert into profiles(id,parent_id) values('${child}','${parent}'),('${sibling}','${parent}'),('${foreign}','${foreignParent}');
      insert into household_devices(id,parent_id,expires_at) values('${device}','${parent}',now()+interval '1 day'),('${otherDevice}','${parent}',now()+interval '1 day'),('${foreignDevice}','${foreignParent}',now()+interval '1 day');
    `);
    await db.exec(
      readFileSync(
        "supabase/migrations/20261026151813_remote_parent_session_control.sql",
        "utf8",
      ),
    );
    await db.exec(
      readFileSync(
        "supabase/migrations/20261118173600_daily_session_allowance.sql",
        "utf8",
      ),
    );
    await db.exec(
      readFileSync(
        "supabase/migrations/20261002020000_atomic_child_admission.sql",
        "utf8",
      ),
    );
    // One unambiguous existing identity; another device has conflicting legacy sessions.
    await db.exec(`insert into child_sessions(profile_id,device_id,token_hash,expires_at) values
      ('${child}','${device}','backfill-one',now()+interval '1 hour'),
      ('${child}','${otherDevice}','backfill-ambiguous-a',now()+interval '1 hour'),
      ('${sibling}','${otherDevice}','backfill-ambiguous-b',now()+interval '1 hour');`);
    await db.exec(migration());
    await db.exec(
      readFileSync(
        "supabase/migrations/20261214044500_shared_viewing.sql",
        "utf8",
      ),
    );
  }, 20_000);
  afterAll(async () => db.close());
  beforeEach(async () => {
    await db.exec(`delete from wn_viewing_links;delete from wn_temporary_limits;
      update household_devices set active_profile_id='${child}' where id='${device}';
      update household_devices set active_profile_id=null where id='${otherDevice}';
      update profiles set session_mode='once',session_state_revision=0,session_parent_blocked=false,session_duration_minutes=null,session_expires_at=null,session_limit_disabled=false,session_paused_seconds=null,pin_enabled=false,pin_hash=null;`);
    await at("2026-12-14T04:45:00Z");
  });
  async function at(t: string) {
    await db.exec(
      `create or replace function wn_session_clock() returns timestamptz language sql volatile as $$ select '${t}'::timestamptz $$`,
    );
  }
  async function command(
    action: string,
    mins: number | null,
    rev: number,
    profile = child,
  ) {
    return (
      await db.query<{ s: { revision: number } | null }>(
        "select wn_shared_control($1,$2,$3,$4,$5) s",
        [parent, profile, action, mins, rev],
      )
    ).rows[0].s;
  }
  async function gate(id = device) {
    return (
      await db.query<{ s: { allowed: boolean; expiresAt: string } }>(
        "select wn_device_window($1,$2) s",
        [parent, id],
      )
    ).rows[0].s;
  }
  it("switch at 11:56:59 preserves deadline, denies replay and resets at 11:59", async () => {
    await command("start", 12, 0);
    await at("2026-12-14T04:56:59Z");
    expect(await admit({ profile: sibling })).toBeTruthy();
    expect(Date.parse((await gate()).expiresAt)).toBe(
      Date.parse("2026-12-14T04:57:00Z"),
    );
    await at("2026-12-14T04:57:00Z");
    expect((await gate()).allowed).toBe(false);
    expect(await admit({ profile: child })).toBeNull();
    expect((await gate(otherDevice)).allowed).toBe(true);
    await at("2026-12-14T04:59:00Z");
    expect((await gate()).allowed).toBe(true);
  });
  it("retains the stricter sibling deadline", async () => {
    await command("start", 12, 0);
    await command("start", 5, 0, sibling);
    await admit({ profile: sibling });
    expect(Date.parse((await gate()).expiresAt)).toBe(
      Date.parse("2026-12-14T04:50Z"),
    );
  });
  it("remote stop follows switch, disable alone cannot lift, parent restores", async () => {
    await command("start", 12, 0);
    await admit({ profile: sibling });
    await command("end", null, 1);
    expect(await gate()).toMatchObject({
      allowed: false,
      receipts: [{ id: child, revision: 2 }],
    });
    expect((await gate()).allowed).toBe(false);
    await command("disable", null, 2);
    expect((await gate()).allowed).toBe(false);
    await command("resume", null, 3);
    expect((await gate()).allowed).toBe(true);
  });
  it("rejects duplicate extensions and keeps a newer deadline across midnight", async () => {
    await command("start", 12, 0);
    const results = await Promise.all([
      command("extend", 10, 1),
      command("extend", 10, 1),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    await at("2026-12-14T05:00:00Z");
    expect(Date.parse((await gate()).expiresAt)).toBe(
      Date.parse("2026-12-14T05:07Z"),
    );
  });
  it("lifts only a new temporary stop after offline reconnect", async () => {
    await command("end", null, 0);
    expect((await gate()).allowed).toBe(false);
    await at("2026-12-14T05:01:00Z");
    expect((await gate()).allowed).toBe(true);
    await db.exec(
      `select wn_control_profile_session_v2('${parent}','${child}','end',null)`,
    );
    await at("2026-12-16T05:01:00Z");
    expect((await gate()).allowed).toBe(false);
  });
  it("keeps daily allowance exhaustion until its own renewal", async () => {
    await command("daily", 5, 0);
    await db.exec(`select wn_shared_resolve('${parent}','${child}',true)`);
    await at("2026-12-14T05:01:00Z");
    expect((await gate()).allowed).toBe(false);
    await at("2026-12-14T12:00:00Z");
    expect((await gate()).allowed).toBe(true);
  });
  it("protects opt-in PIN, first enrollment and foreign household", async () => {
    await db.exec(
      `update profiles set pin_enabled=true,pin_hash='private' where id='${sibling}'`,
    );
    expect(await admit({ profile: sibling })).toBeNull();
    expect(await admit({ profile: sibling, bypass: true })).toBeNull();
    expect(await admit({ device: otherDevice })).toBeNull();
    await expect(admit({ profile: foreign })).rejects.toThrow();
  });
  it.each([
    ["2026-03-08", "2026-03-09T03:59Z"],
    ["2026-11-01", "2026-11-02T04:59Z"],
  ])("uses Eastern DST on %s", async (day, expected) => {
    const value = (
      await db.query<{ t: Date }>("select wn_nightly($1) t", [day + "T06:00Z"])
    ).rows[0].t;
    expect(value.getTime()).toBe(Date.parse(expected));
  });
});
