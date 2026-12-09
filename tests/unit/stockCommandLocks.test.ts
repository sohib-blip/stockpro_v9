import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { uuid_ossp } from "@electric-sql/pglite/contrib/uuid_ossp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Runs the real inbound/outbound SQL commands of the committed schema snapshot
// in an in-memory Postgres 17 (PGlite): a few thousand IMEIs must go in and out
// with at most one advisory lock per confirmation (D3: one lock per IMEI filled
// the shared lock table), and the stock rules must stay the same.

const root = join(__dirname, "../..");
const snapshot = readFileSync(join(root, "supabase/schema/staging-schema.sql"), "utf8");

// Extensions a Supabase project has but PGlite cannot install.
const UNAVAILABLE_EXTENSION = /^CREATE EXTENSION IF NOT EXISTS (pg_stat_statements|supabase_vault) /;

// Minimal stand-in for what every Supabase project already provides.
const SUPABASE_BASELINE = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN;
  CREATE SCHEMA extensions;
  CREATE SCHEMA auth;
  CREATE SCHEMA vault;
  CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
  CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT '{}'::jsonb $$;
`;

const ACTOR_ID = "11111111-1111-4111-8111-111111111111";
const DEVICE_COUNT = 2000;

let db: PGlite;
let binId: string;
let emptyBinId: string;
let emptyBoxId: string;

function imeis(first: number, count: number) {
  return Array.from({ length: count }, (_, index) => `99${String(first + index).padStart(13, "0")}`);
}

function labels(values: string[]) {
  const boxes = [];
  for (let index = 0; index < values.length; index += 50) {
    boxes.push({ device_id: binId, box_no: `BOX-${index / 50}`, floor: "00", imeis: values.slice(index, index + 50) });
  }
  return boxes;
}

async function inbound(values: string[]) {
  const result = await db.query<{ result: { ok: boolean; code?: string; totals: Record<string, number> } }>(
    `select public.confirm_inbound_batch(gen_random_uuid(), $1, 'tester@stockpro.test', 'vendor', 'excel', null, $2::jsonb) as result`,
    [ACTOR_ID, JSON.stringify(labels(values))]
  );
  return result.rows[0].result;
}

async function outbound(values: string[]) {
  const result = await db.query<{ result: { ok: boolean; count: number } }>(
    `select public.confirm_outbound_batch($1::text[], 'tester@stockpro.test', $2, null, 'excel', gen_random_uuid()) as result`,
    [values, ACTOR_ID]
  );
  return result.rows[0].result;
}

// Advisory locks held inside the transaction right after the command
// (PGlite has a single backend and shows pid as null).
async function advisoryLocksDuring(command: () => Promise<unknown>) {
  await db.exec("begin");
  try {
    await command();
    const locks = await db.query<{ count: number }>(
      "select count(*)::int as count from pg_locks where locktype = 'advisory'"
    );
    return locks.rows[0].count;
  } finally {
    await db.exec("rollback");
  }
}

async function count(sql: string, params: unknown[] = []) {
  const result = await db.query<{ count: number }>(sql, params);
  return result.rows[0].count;
}

describe("inbound and outbound stock commands", () => {
  beforeAll(async () => {
    db = new PGlite({ extensions: { pgcrypto, uuid_ossp } });
    await db.exec(SUPABASE_BASELINE);
    await db.exec(
      snapshot
        .split("\n")
        .map((line) => (UNAVAILABLE_EXTENSION.test(line) ? `-- not available in PGlite: ${line}` : line))
        .join("\n")
    );
    await db.query("insert into auth.users (id, email) values ($1, 'tester@stockpro.test')", [ACTOR_ID]);
    binId = (await db.query<{ id: string }>("insert into public.bins (name, active) values ('FMB920', true) returning id")).rows[0].id;
    emptyBinId = (await db.query<{ id: string }>("insert into public.bins (name, active) values ('FMC880', true) returning id")).rows[0].id;
    emptyBoxId = (
      await db.query<{ id: string }>("insert into public.boxes (bin_id, box_code) values ($1, 'EMPTY') returning id", [emptyBinId])
    ).rows[0].id;
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("takes one advisory lock per inbound and none per outbound IMEI", async () => {
    const values = imeis(1, DEVICE_COUNT);
    expect(await advisoryLocksDuring(() => inbound(values))).toBeLessThanOrEqual(1);

    await inbound(values);
    expect(await advisoryLocksDuring(() => outbound(values))).toBe(0);
  }, 60_000);

  it("receives and ships a few thousand IMEIs with the same stock rules", async () => {
    const values = imeis(100_000, DEVICE_COUNT);

    const received = await inbound(values);
    expect(received.ok).toBe(true);
    expect(received.totals.inserted_imeis).toBe(DEVICE_COUNT);
    expect(await count("select count(*)::int as count from public.items where imei = any($1) and status = 'IN'", [values])).toBe(DEVICE_COUNT);

    const again = await inbound(values);
    expect(again).toMatchObject({ ok: false, code: "ALL_IMEIS_ALREADY_IN_STOCK" });

    const shipped = await outbound(values);
    expect(shipped).toMatchObject({ ok: true, count: DEVICE_COUNT });
    expect(await count("select count(*)::int as count from public.items where imei = any($1) and status = 'OUT'", [values])).toBe(DEVICE_COUNT);
    expect(await count("select count(*)::int as count from public.movements where imei = any($1) and type = 'OUT'", [values])).toBe(DEVICE_COUNT);

    await expect(outbound(values)).rejects.toThrow(/OUTBOUND_IMEI_NOT_IN_STOCK/);
    await expect(outbound(imeis(900_000, 1))).rejects.toThrow(/OUTBOUND_IMEIS_NOT_FOUND/);
  }, 60_000);

  it("still refuses an OUT movement for a device with no stock", async () => {
    await expect(
      db.query(
        `insert into public.movements (type, imei, device_id, box_id, actor, created_by, source, qty)
         values ('OUT', '990000000999999', $1, $2, 'tester@stockpro.test', $3, 'excel', 1)`,
        [emptyBinId, emptyBoxId, ACTOR_ID]
      )
    ).rejects.toThrow(/No stock available for device/);
  });
});
