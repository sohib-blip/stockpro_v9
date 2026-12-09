import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signedRequest, TEST_SERVICE_ROLE_KEY } from "./support/signed-request";

// Quality report 2026-12-07: two manual NRD starts at the same moment could
// both pass the "already active?" check. The database now keeps one running
// task per person (20261209140000_one_active_nrd_task.sql) and the start route
// answers the second start like any other "already active" start.

const { client } = vi.hoisted(() => ({ client: { current: null as unknown } }));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => client.current }));
vi.mock("@/lib/api-identity", () => import("../../lib/api-identity"));
vi.mock("@/lib/api-error", () => import("../../lib/api-error"));
vi.mock("@/lib/nrd-time", () => import("../../lib/nrd-time"));
vi.mock("@/lib/nrd-sync", () => ({ trySyncNrdForUser: vi.fn() }));

const root = join(__dirname, "../..");
const migration = readFileSync(
  join(root, "supabase/migrations/20261209140000_one_active_nrd_task.sql"),
  "utf8"
);
const snapshot = readFileSync(join(root, "supabase/schema/staging-schema.sql"), "utf8");
const nrdTable = snapshot.match(/CREATE TABLE IF NOT EXISTS public\.nrd_time_logs \([\s\S]*?\n\);/)?.[0];

const RUNNING = { id: "log-1", task: "Order Checks", started_at: "2026-12-09T09:00:00.000Z" };

// The start route's two queries: the running task (select ... limit) and the insert.
function fakeNrdClient(runningReads: unknown[][], insertError: { code: string } | null) {
  let reads = 0;
  const inserts: unknown[] = [];
  return {
    inserts,
    from: () => {
      const query: Record<string, unknown> = {};
      for (const method of ["select", "eq", "is"]) query[method] = () => query;
      query.limit = async () => ({ data: runningReads[reads++] ?? [], error: null });
      query.insert = (row: unknown) => {
        inserts.push(row);
        return { select: () => ({ single: async () => ({ data: insertError ? null : row, error: insertError }) }) };
      };
      return query;
    },
  };
}

async function start() {
  const route = await import("../../app/api/nrd/start/route");
  const response = await route.POST(
    signedRequest("/api/nrd/start", { method: "POST", role: "admin", body: { task: "Order Checks" } })
  );
  return { status: response.status, json: await response.json() };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  client.current = null;
});

describe("NRD start", () => {
  it("answers a start that lost the race like any 'already active' start", async () => {
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", TEST_SERVICE_ROLE_KEY);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T09:30:00.000Z"));
    // Nothing running when checked, then the other start's task exists.
    const fake = fakeNrdClient([[], [RUNNING]], { code: "23505" });
    client.current = fake;

    expect(await start()).toEqual({
      status: 400,
      json: { ok: false, error: "You already have an active NRD task running.", active: RUNNING },
    });
    expect(fake.inserts).toHaveLength(1);
  });

  it("still starts a task when none is running", async () => {
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", TEST_SERVICE_ROLE_KEY);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T09:30:00.000Z"));
    client.current = fakeNrdClient([[]], null);

    const result = await start();
    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({ ok: true, row: { task: "Order Checks", period_month: "2026-12" } });
  });
});

describe("one running NRD task per person (migration)", () => {
  async function database() {
    if (!nrdTable) throw new Error("nrd_time_logs is missing from the schema snapshot");
    const db = new PGlite();
    await db.exec(nrdTable);
    return db;
  }

  async function addTask(db: PGlite, email: string, endedAt: string | null) {
    await db.query(
      "insert into public.nrd_time_logs (user_email, task, started_at, ended_at, period_month) values ($1, 'Task', now(), $2, '2026-12')",
      [email, endedAt]
    );
  }

  it("stops without changing anything when someone already has two running tasks", async () => {
    const db = await database();
    try {
      await addTask(db, "a@stockpro.test", null);
      await addTask(db, "a@stockpro.test", null);
      await expect(db.exec(migration)).rejects.toThrow(/Several running NRD tasks/);
      await db.exec("rollback");
      const index = await db.query("select 1 from pg_indexes where indexname = 'nrd_time_logs_one_active_per_user'");
      expect(index.rows).toHaveLength(0);
    } finally {
      await db.close();
    }
  });

  it("refuses a second running task for the same person only", async () => {
    const db = await database();
    try {
      await addTask(db, "a@stockpro.test", "2026-12-08T10:00:00Z");
      await addTask(db, "a@stockpro.test", null);
      await db.exec(migration);

      await expect(addTask(db, "a@stockpro.test", null)).rejects.toMatchObject({ code: "23505" });
      await addTask(db, "b@stockpro.test", null);
      await addTask(db, "a@stockpro.test", "2026-12-09T10:00:00Z");
      await db.exec("update public.nrd_time_logs set ended_at = now() where user_email = 'a@stockpro.test'");
      await addTask(db, "a@stockpro.test", null);

      const running = await db.query<{ user_email: string; count: number }>(
        "select user_email, count(*)::int as count from public.nrd_time_logs where ended_at is null group by user_email order by user_email"
      );
      expect(running.rows).toEqual([
        { user_email: "a@stockpro.test", count: 1 },
        { user_email: "b@stockpro.test", count: 1 },
      ]);
    } finally {
      await db.close();
    }
  });

  it("is reflected in the schema snapshot", () => {
    expect(
      snapshot.includes(
        "CREATE UNIQUE INDEX nrd_time_logs_one_active_per_user ON public.nrd_time_logs USING btree (user_email) WHERE (ended_at IS NULL);"
      )
    ).toBe(true);
  });
});
