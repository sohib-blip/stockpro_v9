import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { relative, resolve } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import * as XLSX from "xlsx";
import {
  accessTokenFor,
  assertStagingRunClean,
  cleanupStagingRun,
  countAccessoryMovements,
  countInboundBatchesByReference,
  createStagingRun,
  readAccessoryStock,
  readPackagingStock,
  readItem,
  readReturnMovement,
  readReturnRecord,
  readReturnRecords,
  readSupplyForProduct,
  type StagingRun,
} from "./support/staging-run";
import { requireStagingEnvironment } from "./support/environment";

let run: StagingRun;

type ApiOperation = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  pathname: string;
};

function discoverProtectedApiOperations() {
  const apiRoot = resolve(process.cwd(), "app", "api");
  const publicOperations = new Set([
    "POST /api/auth/login",
    "PATCH /api/auth/connection-event",
    "GET /api/cron/low-stock",
    "GET /api/cron/nrd",
  ]);
  const operations: ApiOperation[] = [];

  function visit(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (entry.name !== "route.ts") continue;

      const routeDirectory = relative(apiRoot, directory).split("\\").join("/");
      const pathname = `/api/${routeDirectory}`;
      const source = readFileSync(path, "utf8");
      // Plain handlers and handlers built with apiRoute (lib/api/route.ts).
      const methods = source.matchAll(
        /export (?:async function|const) (GET|POST|PUT|PATCH|DELETE)\b/g
      );
      for (const match of methods) {
        const method = match[1] as ApiOperation["method"];
        if (!publicOperations.has(`${method} ${pathname}`)) {
          operations.push({ method, pathname });
        }
      }
    }
  }

  visit(apiRoot);
  return operations.sort((a, b) =>
    `${a.pathname}:${a.method}`.localeCompare(`${b.pathname}:${b.method}`)
  );
}

const MAX_LOGIN_RETRIES = 2;

async function waitForLoginWindow(retryAfter: string | undefined) {
  const waitMs = Math.min(65, Math.max(1, Number(retryAfter) || 5)) * 1000;
  test.info().setTimeout(test.info().timeout + waitMs);
  await new Promise((resolve) => setTimeout(resolve, waitMs));
}

async function login(page: Page, role: "admin" | "operator" | "viewer") {
  const user = run.users[role];
  await page.goto("/login");
  let loginBody: { requires_takeover?: boolean; session: { access_token: string } };
  for (let attempt = 1; ; attempt++) {
    await page.getByLabel("Email").fill(user.email);
    await page.getByLabel("Password").fill(user.password);
    const loginResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/auth/login"
    );
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const loginResponse = await loginResponsePromise;
    // The suite signs the same test users in many times; the app allows 10
    // sign-ins per account per clock minute, so wait for the next window.
    if (loginResponse.status() === 429 && attempt <= MAX_LOGIN_RETRIES) {
      await waitForLoginWindow(loginResponse.headers()["retry-after"]);
      continue;
    }
    loginBody = await loginResponse.json();
    break;
  }

  const takeover = page.getByRole("button", { name: "Take over session" });
  if (loginBody.requires_takeover) {
    await expect(takeover).toBeVisible();
    await takeover.click();
  }

  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByText("Test environment — do not process real inventory")).toBeVisible();
  return String(loginBody.session.access_token);
}

async function signOut(page: Page) {
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
}

function spreadsheetPath(name: string) {
  const directory = resolve(process.cwd(), "test-results", "fixtures");
  mkdirSync(directory, { recursive: true });
  return resolve(directory, name);
}

function reportingMonth(offset: number) {
  const now = new Date();
  const date = new Date(now.getFullYear(), now.getMonth() - offset, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function createQuicklinkSpreadsheet(path: string) {
  const sheet = XLSX.utils.aoa_to_sheet([
    ["IMEI", "Carton"],
    [run.spreadsheetImei, `${run.bin.name}-${run.spreadsheetBox}`],
  ]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Inbound");
  XLSX.writeFile(workbook, path);
}

function createEndOfDayDeviceSpreadsheet(path: string, imei: string) {
  const sheet = XLSX.utils.aoa_to_sheet([
    ["End of Day Report"],
    ["Generated for StockPro E2E"],
    [],
    [],
    ["Order Ref", "Item Type", "IMEI / ID", "Companion Device IMEI"],
    ["E2E-OUTBOUND", "OBD", imei, "N/A"],
  ]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Outbound");
  XLSX.writeFile(workbook, path);
}

function createAccessorySpreadsheet(path: string) {
  const sheet = XLSX.utils.aoa_to_sheet([
    ["End of Day Report"],
    ["Generated for StockPro E2E"],
    [],
    [],
    ["Order Ref", "Item Type", "IMEI / ID", "Companion Device IMEI"],
    ["E2E-ACCESSORY", run.accessory.name, "N/A", "N/A"],
  ]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Outbound");
  XLSX.writeFile(workbook, path);
}

function createAutomaticAccessorySpreadsheet(path: string) {
  const sheet = XLSX.utils.aoa_to_sheet([
    ["End of Day Report"],
    ["Generated for StockPro E2E"],
    [],
    [],
    ["Order Ref", "Item Type", "IMEI / ID", "Companion Device IMEI"],
    ["E2E-AUTOMATIC", "OBD", run.manualImei, "N/A"],
  ]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Automatic Accessories");
  XLSX.writeFile(workbook, path);
}

function createDispatchPlanningSpreadsheet(path: string, orderId = `E2E-${run.stamp}`) {
  const sheet = XLSX.utils.aoa_to_sheet([
    ["Kinesis Vehicle Sheet"],
    [`Generated Date: ${new Date().toISOString()}`],
    [],
    [],
    [
      "Vehicle Registration",
      "Hardware Type",
      "Device Type",
      "Order ID",
      "Order Line ID",
      "Destination Country",
      "Company Name",
    ],
    [
      "E2E-VEHICLE",
      "ATOM",
      `Teltonika - Atom-E 4G - ${run.dispatchRuleDevice.name}`,
      orderId,
      `LINE-${run.stamp}`,
      "BE",
      "StockPro E2E Customer",
    ],
  ]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Vehicles");
  XLSX.writeFile(workbook, path);
}

function createEcan02DispatchPlanningSpreadsheet(path: string) {
  const sheet = XLSX.utils.aoa_to_sheet([
    ["Kinesis Vehicle Sheet"],
    [`Generated Date: ${new Date().toISOString()}`],
    [],
    [],
    [
      "Vehicle Registration",
      "Hardware Type",
      "Device Type",
      "Order ID",
      "Order Line ID",
      "Destination Country",
      "Company Name",
    ],
    [
      "E2E-ECAN-VEHICLE",
      "Teltonika Contactless CAN - ECAN02",
      "Teltonika - Hard-Wired+CAN - FMB140",
      `E2E-ECAN-${run.stamp}`,
      `ECAN-LINE-${run.stamp}`,
      "BE",
      "StockPro ECAN Customer",
    ],
  ]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Vehicles");
  XLSX.writeFile(workbook, path);
}

async function expectDownload(
  page: Page,
  trigger: Locator,
  filename: RegExp
) {
  const downloadPromise = page.waitForEvent("download");
  await trigger.click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(filename);
  expect(await download.failure()).toBeNull();

  const stream = await download.createReadStream();
  expect(stream).not.toBeNull();
  let bytes = 0;
  for await (const chunk of stream!) bytes += chunk.length;
  expect(bytes).toBeGreaterThan(100);
}

test("persists the selected language and dark mode", async ({ page }) => {
  await page.goto("/login");

  await page.getByLabel("Choose language").selectOption("fr");
  await expect(page.getByRole("heading", { name: "Se connecter" })).toBeVisible();

  await page.getByLabel("Choisir la langue").selectOption("nl");
  await expect(page.getByRole("heading", { name: "Aanmelden" })).toBeVisible();

  await page.getByRole("button", { name: "Donkere modus inschakelen" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("html")).toHaveAttribute("lang", "nl");
  await expect(page.getByRole("heading", { name: "Aanmelden" })).toBeVisible();
});

test.describe.serial("StockPro staging end-to-end", () => {
  test.beforeAll(async () => {
    run = await createStagingRun();
  });

  test.afterAll(async () => {
    if (run) {
      await cleanupStagingRun(run);
      await assertStagingRunClean(run);
    }
  });

  test("requires authentication on every private API operation", async ({
    request,
  }) => {
    const operations = discoverProtectedApiOperations();
    expect(operations.length).toBeGreaterThan(95);

    for (const operation of operations) {
      const response = await request.fetch(operation.pathname, {
        method: operation.method,
      });
      expect(
        response.status(),
        `${operation.method} ${operation.pathname}`
      ).toBe(401);
      await expect(response.json()).resolves.toMatchObject({
        ok: false,
        error: "Authentication required",
      });
    }
  });

  test("protects private pages and completes the login/logout flow", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();

    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByText("Please enter an email and a password")).toBeVisible();

    await page.getByLabel("Email").fill(run.users.admin.email);
    await page.getByLabel("Password").fill("definitely-not-the-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByText("Incorrect email or password")).toBeVisible();

    await login(page, "admin");
    await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Admin", exact: true }).click();
    await expect(page.getByRole("heading", { name: "User Access" })).toBeVisible();
    await expect(page.getByText(run.users.operator.email)).toBeVisible();
    await expect(page.getByText(run.users.viewer.email)).toBeVisible();

    await page.getByRole("link", { name: "Connections", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Connections" })).toBeVisible();
    await expect(page.locator(".connections-table")).toContainText(run.users.admin.email);
    await expect(page.locator(".connections-table")).toContainText("Successful");
    await expect(page.locator(".connections-table")).toContainText("Failed");
    await page.getByRole("link", { name: "User Access", exact: true }).click();

    const inviteCard = page.locator(".admin-invite-card");
    await inviteCard.getByPlaceholder("colleague@company.com").fill(run.inviteEmail);
    await inviteCard.locator("select").selectOption("viewer");
    await inviteCard.getByRole("button", { name: "Send Invitation" }).click();
    const invitationSent = page.getByText("Invitation sent and access configured");
    // Supabase "email rate limit exceeded", shown in plain words.
    const invitationRateLimit = page.getByText(
      "Too many invitation emails were sent. Try again later."
    );
    await expect(invitationSent.or(invitationRateLimit)).toBeVisible();

    if (await invitationSent.isVisible()) {
      const invitedUser = page.locator("article").filter({ hasText: run.inviteEmail });
      await expect(invitedUser).toBeVisible();
      await invitedUser.locator("select").selectOption("operator");
      await invitedUser.getByRole("button", { name: "Save Changes" }).click();
      await expect(page.getByText(`Permissions saved for ${run.inviteEmail}`)).toBeVisible();
    } else {
      const viewerUser = page.locator("article").filter({ hasText: run.users.viewer.email });
      await viewerUser.locator("select").selectOption("operator");
      await viewerUser.getByRole("button", { name: "Save Changes" }).click();
      await expect(
        page.getByText(`Permissions saved for ${run.users.viewer.email}`)
      ).toBeVisible();
      await viewerUser.locator("select").selectOption("viewer");
      await viewerUser.getByRole("button", { name: "Save Changes" }).click();
      await expect(
        page.getByText(`Permissions saved for ${run.users.viewer.email}`)
      ).toBeVisible();
    }
    await signOut(page);
  });

  test("preserves an unfinished form when the tab returns to the foreground", async ({
    page,
  }) => {
    await login(page, "operator");
    await page.goto("/inbound");
    await expect(
      page.getByRole("heading", { name: "Inbound Processing" })
    ).toBeVisible();

    const reference = `E2E unfinished draft ${run.stamp}`;
    await page.getByLabel("Inbound reference").fill(reference);
    await page.getByLabel("Manual inbound IMEIs").fill(run.manualImei);

    await page.evaluate(async () => {
      let visibility: DocumentVisibilityState = "hidden";
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => visibility,
      });
      document.dispatchEvent(new Event("visibilitychange"));
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((resolve) => window.setTimeout(resolve, 1_000));
    });

    await expect(page.getByLabel("Inbound reference")).toHaveValue(reference);
    await expect(page.getByLabel("Manual inbound IMEIs")).toHaveValue(
      run.manualImei
    );
    await signOut(page);
  });

  test("rejects an older token immediately after a secure takeover", async ({
    browser,
    request,
  }) => {
    const firstContext = await browser.newContext();
    const secondContext = await browser.newContext();
    const firstPage = await firstContext.newPage();
    const secondPage = await secondContext.newPage();

    try {
      const displacedToken = await login(firstPage, "admin");

      const user = run.users.admin;
      await secondPage.goto("/login");
      await secondPage.getByLabel("Email").fill(user.email);
      await secondPage.getByLabel("Password").fill(user.password);
      const loginResponsePromise = secondPage.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/auth/login"
      );
      await secondPage.getByRole("button", { name: "Sign in", exact: true }).click();
      const loginResponse = await loginResponsePromise;
      const loginBody = await loginResponse.json();
      await expect(
        secondPage.getByRole("button", { name: "Take over session" })
      ).toBeVisible();
      await secondPage.getByRole("button", { name: "Take over session" }).click();
      await expect(secondPage).toHaveURL(/\/dashboard$/);

      const displacedRequest = await request.get("/api/dashboard/summary", {
        headers: { Authorization: `Bearer ${displacedToken}` },
      });
      expect(displacedRequest.status()).toBe(401);

      const currentToken = String(loginBody.session.access_token);
      const currentRequest = await request.get("/api/dashboard/summary", {
        headers: { Authorization: `Bearer ${currentToken}` },
      });
      expect(currentRequest.status()).toBe(200);

      const staging = requireStagingEnvironment();
      const directRoleRows = async (token: string) => {
        const response = await fetch(
          `${staging.supabaseUrl}/rest/v1/user_roles?select=user_id`,
          {
            headers: {
              apikey: staging.anonKey,
              Authorization: `Bearer ${token}`,
            },
          }
        );
        expect(response.status).toBe(200);
        return (await response.json()) as Array<{ user_id: string }>;
      };
      expect(await directRoleRows(displacedToken)).toEqual([]);
      expect(await directRoleRows(currentToken)).toEqual([
        { user_id: run.users.admin.id },
      ]);

      await expect(firstPage).toHaveURL(/\/login(?:\?reason=session-expired)?$/, {
        timeout: 35_000,
      });
      await expect(
        firstPage.getByText(
          "Your previous session was closed because this account signed in on another device."
        )
      ).toBeVisible();
      await secondPage.goto("/admin/connections");
      await expect(secondPage.locator(".connections-table")).toContainText(
        "Session takeover"
      );
      await signOut(secondPage);
    } finally {
      await firstContext.close();
      await secondContext.close();
    }
  });

  test("enforces viewer, operator and admin permissions in UI and APIs", async ({ page, request }) => {
    const viewerToken = await accessTokenFor(run.users.viewer);
    const operatorToken = await accessTokenFor(run.users.operator);

    const unauthenticated = await request.get("/api/dashboard/summary");
    expect(unauthenticated.status()).toBe(401);

    const viewerDashboard = await request.get("/api/dashboard/summary", {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerDashboard.status()).toBe(200);

    const viewerAdmin = await request.get("/api/admin/users", {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerAdmin.status()).toBe(403);

    const viewerStockExport = await request.get("/api/dashboard/export", {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerStockExport.status()).toBe(403);

    const viewerCountSheet = await request.get(
      "/api/dashboard/export-count-sheet",
      { headers: { Authorization: `Bearer ${viewerToken}` } }
    );
    expect(viewerCountSheet.status()).toBe(403);

    const operatorStockExport = await request.get("/api/dashboard/export", {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    expect(operatorStockExport.status()).toBe(200);

    const operatorCountSheet = await request.get(
      "/api/dashboard/export-count-sheet",
      { headers: { Authorization: `Bearer ${operatorToken}` } }
    );
    expect(operatorCountSheet.status()).toBe(200);

    const viewerRuleUpdate = await request.post("/api/bins/templates/save", {
      headers: { Authorization: `Bearer ${viewerToken}` },
      data: {
        device_id: run.bin.id,
        accessory_bin_id: run.accessory.id,
        quantity: 1,
        per_devices: 1,
      },
    });
    expect(viewerRuleUpdate.status()).toBe(403);

    const operatorRuleUpdate = await request.post("/api/bins/templates/save", {
      headers: { Authorization: `Bearer ${operatorToken}` },
      data: {
        device_id: run.bin.id,
        accessory_bin_id: run.accessory.id,
        quantity: 1,
        per_devices: 1,
      },
    });
    expect(operatorRuleUpdate.status()).toBe(200);
    expect((await operatorRuleUpdate.json()).ok).toBe(true);

    const viewerPackaging = await request.get("/api/packaging/list", {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerPackaging.status()).toBe(403);

    const operatorPackaging = await request.get("/api/packaging/list", {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    expect(operatorPackaging.status()).toBe(200);

    const minStockUpdate = await request.post("/api/bins/update-min-stock", {
      headers: { Authorization: `Bearer ${operatorToken}` },
      data: { device_id: run.bin.id, min_stock: 2 },
    });
    expect(minStockUpdate.status()).toBe(200);
    expect((await minStockUpdate.json()).ok).toBe(true);

    await login(page, "viewer");
    await expect(page.getByRole("link", { name: "Dashboard" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Export Stock" })).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Export Count Sheet" })
    ).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Receiving" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);
    await page.goto("/admin");
    await expect(page).toHaveURL(/\/denied$/);
    await expect(page.getByRole("heading", { name: "You don't have access to this page" })).toBeVisible();
    await signOut(page);
  });

  test("enforces live row-level security for browser database tokens", async () => {
    const staging = requireStagingEnvironment();
    const operatorToken = await accessTokenFor(run.users.operator);
    const viewerToken = await accessTokenFor(run.users.viewer);

    async function directResponse(
      token: string,
      table: string,
      query: string
    ) {
      return fetch(
        `${staging.supabaseUrl}/rest/v1/${table}?${query}`,
        {
          headers: {
            apikey: staging.anonKey,
            Authorization: `Bearer ${token}`,
          },
        }
      );
    }

    async function directRows(
      token: string,
      table: string,
      query: string
    ) {
      const response = await directResponse(token, table, query);
      expect(response.status, `${table}?${query}`).toBe(200);
      return response.json();
    }

    expect(
      await directRows(
        viewerToken,
        "bins",
        `select=id,name&id=eq.${run.bin.id}`
      )
    ).toEqual([{ id: run.bin.id, name: run.bin.name }]);

    for (const token of [operatorToken, viewerToken]) {
      for (const [table, query] of [
        ["items", `select=item_id,imei&imei=eq.${run.manualImei}`],
        ["movements", `select=item_id,imei&imei=eq.${run.manualImei}`],
        ["return_records", `select=item_id,imei&imei=eq.${run.manualImei}`],
        ["packaging_types", "select=id,code&limit=1"],
        ["packaging_stock_movements", "select=id,reason&limit=1"],
        ["dispatch_batches", "select=id,source_filename&limit=1"],
      ]) {
        const response = await directResponse(
          token,
          table,
          query
        );
        expect(response.status, `${table}?${query}`).toBe(403);
      }
    }

    expect(
      await directRows(
        viewerToken,
        "user_roles",
        "select=user_id,role&order=user_id"
      )
    ).toEqual([{ user_id: run.users.viewer.id, role: "viewer" }]);
  });

  test("returns controlled client errors for invalid operational commands", async ({
    request,
  }) => {
    const operatorToken = await accessTokenFor(run.users.operator);
    const operations: ApiOperation[] = [
      { method: "POST", pathname: "/api/inbound/manual-preview" },
      { method: "POST", pathname: "/api/inbound/manual-confirm" },
      { method: "POST", pathname: "/api/inbound/confirm" },
      { method: "POST", pathname: "/api/outbound/eod-confirm" },
      { method: "POST", pathname: "/api/returns/preview" },
      { method: "POST", pathname: "/api/returns/confirm" },
      { method: "POST", pathname: "/api/transfer/preview" },
      { method: "POST", pathname: "/api/transfer/confirm" },
      { method: "POST", pathname: "/api/accessories/outbound/manual" },
      { method: "POST", pathname: "/api/accessory-bins/create" },
      { method: "POST", pathname: "/api/accessory-bins/update" },
      { method: "POST", pathname: "/api/accessory-bins/delete" },
      { method: "POST", pathname: "/api/accessory-bins/toggle-active" },
      { method: "POST", pathname: "/api/packaging/create" },
      { method: "POST", pathname: "/api/packaging/update" },
      { method: "POST", pathname: "/api/packaging/toggle-active" },
      { method: "POST", pathname: "/api/packaging/adjust" },
      { method: "POST", pathname: "/api/dispatch-planning/preview" },
      { method: "POST", pathname: "/api/dispatch-planning/confirm" },
      { method: "POST", pathname: "/api/dispatch-planning/undo" },
      { method: "POST", pathname: "/api/bins/templates/save" },
      { method: "POST", pathname: "/api/bins/templates/delete" },
      { method: "POST", pathname: "/api/bins/update-min-stock" },
      { method: "POST", pathname: "/api/labels/generate" },
      { method: "POST", pathname: "/api/nrd/start" },
      { method: "POST", pathname: "/api/nrd/stop" },
      { method: "POST", pathname: "/api/supply/create" },
      { method: "PUT", pathname: "/api/supply/update" },
      { method: "DELETE", pathname: "/api/supply/delete" },
    ];

    for (const operation of operations) {
      const response = await request.fetch(operation.pathname, {
        method: operation.method,
        headers: {
          Authorization: `Bearer ${operatorToken}`,
          "Content-Type": "application/json",
        },
        data: {},
      });
      expect(
        response.status(),
        `${operation.method} ${operation.pathname}`
      ).toBeGreaterThanOrEqual(400);
      expect(
        response.status(),
        `${operation.method} ${operation.pathname}`
      ).toBeLessThan(500);
      const body = await response.json();
      expect(body.ok, `${operation.method} ${operation.pathname}`).not.toBe(true);
      expect(typeof body.error, `${operation.method} ${operation.pathname}`).toBe(
        "string"
      );
    }
  });

  test("opens every operator module with the professional navigation", async ({ page }) => {
    await login(page, "operator");
    await expect(page.getByRole("button", { name: "Export Stock" })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Export Count Sheet" })
    ).toBeVisible();

    const modules = [
      ["/dashboard", "Dashboard"],
      ["/supply", "Supply Orders"],
      ["/inbound", "Inbound Processing"],
      ["/outbound", "Device Outbound"],
      ["/accessories", "Accessory Outbound"],
      ["/dispatch-planning", "Dispatch Planning"],
      ["/bins", "Inventory Setup"],
      ["/labels", "Label Printing"],
      ["/returns", "Customer Returns"],
      ["/transfer", "Stock Transfers"],
      ["/nrd", "NRD Tracking"],
    ] as const;

    for (const [path, heading] of modules) {
      await page.goto(path);
      await expect(page.getByRole("heading", { name: heading })).toBeVisible();
    }

    await page.goto("/admin");
    await expect(page).toHaveURL(/\/denied$/);
    await signOut(page);
  });

  test("shows every device bin on the dashboard without pagination", async ({
    page,
    request,
  }) => {
    const viewerToken = await accessTokenFor(run.users.viewer);
    const response = await request.get("/api/dashboard/bins", {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(response.status()).toBe(200);
    const payload = await response.json();
    const salesResponse = await request.get("/api/dashboard/sales", {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(salesResponse.status()).toBe(200);
    const salesPayload = await salesResponse.json();

    await login(page, "viewer");

    await expect(page.locator(".device-table tbody tr")).toHaveCount(
      payload.rows.length
    );
    await expect(page.getByText(/device bins · all devices shown/)).toBeVisible();

    const sideCardsLayout = await page
      .locator(".dashboard-insights-grid")
      .evaluate((grid) => {
        const chartCard = grid.querySelector<HTMLElement>(
          ".dashboard-chart-card"
        );
        const stack = grid.querySelector<HTMLElement>(".dashboard-side-stack");
        if (!chartCard || !stack) return null;

        const topDevices = stack.querySelector<HTMLElement>(".top-devices-card");
        const recentActivity = stack.querySelector<HTMLElement>(
          ".recent-activity-card"
        );
        const topDeviceList = stack.querySelector<HTMLElement>(
          ".top-device-list"
        );
        const topDeviceRows = Array.from(
          stack.querySelectorAll<HTMLElement>(".top-device-row")
        );
        const recentActivityList = stack.querySelector<HTMLElement>(
          ".recent-activity-list"
        );
        if (
          !topDevices ||
          !recentActivity ||
          !topDeviceList ||
          !recentActivityList
        ) {
          return null;
        }

        const chartCardRect = chartCard.getBoundingClientRect();
        const stackRect = stack.getBoundingClientRect();
        const topDevicesRect = topDevices.getBoundingClientRect();
        const recentActivityRect = recentActivity.getBoundingClientRect();
        return {
          chartCardHeight: chartCardRect.height,
          stackHeight: stackRect.height,
          topDevicesBottom: topDevicesRect.bottom,
          recentActivityTop: recentActivity.getBoundingClientRect().top,
          topDeviceListBottom: topDeviceList.getBoundingClientRect().bottom,
          topDeviceRows: topDeviceRows.length,
          lastTopDeviceBottom:
            topDeviceRows.at(-1)?.getBoundingClientRect().bottom ?? 0,
          recentActivityListBottom:
            recentActivityList.getBoundingClientRect().bottom,
          recentActivityBottom: recentActivityRect.bottom,
          topDeviceListOverflowY: getComputedStyle(topDeviceList).overflowY,
          recentActivityListOverflowY:
            getComputedStyle(recentActivityList).overflowY,
        };
      });
    expect(sideCardsLayout).not.toBeNull();
    expect(sideCardsLayout?.chartCardHeight).toBeLessThan(500);
    expect(
      Math.abs(
        (sideCardsLayout?.chartCardHeight ?? 0) -
          (sideCardsLayout?.stackHeight ?? 0)
      )
    ).toBeLessThanOrEqual(1);
    expect(sideCardsLayout?.topDeviceRows).toBe(
      Math.min(3, salesPayload.rows.length)
    );
    expect(sideCardsLayout?.topDeviceListOverflowY).toBe("hidden");
    expect(sideCardsLayout?.recentActivityListOverflowY).toBe("auto");
    expect(sideCardsLayout?.lastTopDeviceBottom).toBeLessThanOrEqual(
      sideCardsLayout?.topDeviceListBottom ?? 0
    );
    expect(sideCardsLayout?.topDeviceListBottom).toBeLessThanOrEqual(
      sideCardsLayout?.topDevicesBottom ?? 0
    );
    expect(sideCardsLayout?.recentActivityListBottom).toBeLessThanOrEqual(
      sideCardsLayout?.recentActivityBottom ?? 0
    );
    expect(sideCardsLayout?.topDevicesBottom).toBeLessThan(
      sideCardsLayout?.recentActivityTop ?? 0
    );

    const rankingTrigger = page.getByRole("button", {
      name: "View all shipped devices",
    });
    await expect(rankingTrigger).toBeVisible();
    await rankingTrigger.click();

    const rankingDialog = page.getByRole("dialog", {
      name: "Complete shipped device ranking",
    });
    await expect(rankingDialog).toBeVisible();
    await expect(rankingDialog.locator(".dashboard-ranking-row")).toHaveCount(
      salesPayload.rows.length
    );
    if (salesPayload.rows.length > 0) {
      await expect(rankingDialog).toContainText(salesPayload.rows[0].device);
      await expect(rankingDialog).toContainText(
        Number(salesPayload.rows[0].total_out).toLocaleString("en-GB")
      );
    }
    await rankingDialog.getByRole("button", { name: "Close" }).click();
    await expect(rankingDialog).toBeHidden();

    await signOut(page);
  });

  test("uses the wide desktop canvas and keeps supply routes readable", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await login(page, "operator");
    await page.goto("/supply");

    const layout = await page.locator(".supply-prototype-page").evaluate((pageRoot) => {
      const appContent = pageRoot.closest<HTMLElement>(".app-content");
      const table = pageRoot.querySelector<HTMLTableElement>(
        ".supply-orders-table"
      );
      const createdByHeader = table?.querySelector<HTMLElement>(
        "thead th:nth-child(2)"
      );
      const routeHeader = table?.querySelector<HTMLElement>(
        "thead th:nth-child(3)"
      );
      const firstCreatedBy = table?.querySelector<HTMLElement>(
        "tbody td:nth-child(2)"
      );
      const firstRoute = table?.querySelector<HTMLElement>(
        "tbody td:nth-child(3)"
      );
      const routeDisplay =
        firstRoute?.querySelector<HTMLElement>(".supply-route");

      if (
        !appContent ||
        !table ||
        !createdByHeader ||
        !routeHeader
      ) {
        return null;
      }

      const pageRect = pageRoot.getBoundingClientRect();
      const appContentRect = appContent.getBoundingClientRect();
      const createdByRect = createdByHeader.getBoundingClientRect();
      const routeRect = routeHeader.getBoundingClientRect();
      const createdByCellRect = firstCreatedBy?.getBoundingClientRect();
      const routeCellRect = firstRoute?.getBoundingClientRect();
      const routeDisplayRect = routeDisplay?.getBoundingClientRect();

      return {
        viewportWidth: window.innerWidth,
        pageLeft: pageRect.left,
        pageRight: pageRect.right,
        appContentWidth: appContentRect.width,
        headersSeparated: createdByRect.right <= routeRect.left,
        cellsSeparated:
          !createdByCellRect ||
          !routeCellRect ||
          createdByCellRect.right <= routeCellRect.left,
        routeFits:
          !routeDisplayRect ||
          !routeCellRect ||
          routeDisplayRect.right <= routeCellRect.right,
        routeCodes: routeDisplay?.textContent?.replace(/\s+/g, " ").trim() || "",
      };
    });

    expect(layout).not.toBeNull();
    expect(layout?.pageLeft).toBeLessThanOrEqual(48);
    expect(
      (layout?.viewportWidth ?? 0) - (layout?.pageRight ?? 0)
    ).toBeLessThanOrEqual(48);
    expect(layout?.appContentWidth).toBeGreaterThanOrEqual(1500);
    expect(layout?.headersSeparated).toBe(true);
    expect(layout?.cellsSeparated).toBe(true);
    expect(layout?.routeFits).toBe(true);
    if (layout?.routeCodes) {
      expect(layout.routeCodes).toMatch(/UK\s*→\s*.*BE/);
    }

    await signOut(page);
  });

  test("keeps the accessory form aligned with its preview in both input modes", async ({
    page,
  }) => {
    await login(page, "operator");
    await page.goto("/accessories");

    const readLayout = () =>
      page.locator(".accessories-process-grid").evaluate((grid) => {
        const input = grid.querySelector<HTMLElement>(
          ":scope > .prototype-process-input-column"
        );
        const preview = grid.querySelector<HTMLElement>(
          ":scope > .prototype-empty-preview"
        );
        const fileInput = grid.querySelector<HTMLInputElement>(
          'input[type="file"]'
        );
        if (!input || !preview) return null;

        return {
          inputHeight: input.getBoundingClientRect().height,
          previewHeight: preview.getBoundingClientRect().height,
          inputOverflow: input.scrollHeight - input.clientHeight,
          fileOverflow: fileInput
            ? fileInput.scrollWidth - fileInput.clientWidth
            : 0,
        };
      });

    const manualLayout = await readLayout();
    expect(manualLayout).not.toBeNull();
    expect(manualLayout?.inputOverflow).toBeLessThanOrEqual(1);
    expect(
      Math.abs(
        (manualLayout?.inputHeight ?? 0) - (manualLayout?.previewHeight ?? 0)
      )
    ).toBeLessThanOrEqual(1);

    await page.getByRole("button", { name: "Spreadsheet", exact: true }).click();
    await expect(page.getByLabel("Accessory spreadsheet file")).toBeVisible();

    const spreadsheetLayout = await readLayout();
    expect(spreadsheetLayout).not.toBeNull();
    expect(spreadsheetLayout?.inputOverflow).toBeLessThanOrEqual(1);
    expect(spreadsheetLayout?.fileOverflow).toBeLessThanOrEqual(1);
    expect(
      Math.abs(
        (spreadsheetLayout?.inputHeight ?? 0) -
          (spreadsheetLayout?.previewHeight ?? 0)
      )
    ).toBeLessThanOrEqual(1);

    await signOut(page);
  });

  test("runs an IMEI through inbound, transfer, outbound and customer return", async ({ page, request }) => {
    const outboundReference = `E2E-OUT-${run.stamp}`;
    const operatorToken = await login(page, "operator");

    await page.goto("/inbound");
    await page.getByLabel("Inbound reference").fill(`E2E inbound ${run.stamp}`);
    await page.getByLabel("Manual inbound device").selectOption(run.bin.id);
    await expect(page.getByLabel("Manual inbound device")).toHaveValue(run.bin.id);
    await page.getByLabel("Manual inbound box").fill(run.manualBox);
    await page.getByLabel("Manual inbound floor").selectOption("00");
    await page.getByLabel("Manual inbound IMEIs").fill(run.manualImei);
    await page.getByRole("button", { name: "Preview Inbound" }).click();
    await expect(page.getByText("Preview ready — no blocking problems")).toBeVisible();
    await expect(page.getByText("1 valid")).toBeVisible();
    const manualPreview = page.locator(".prototype-preview-card").filter({
      hasText: "Preview ready — no blocking problems",
    });
    await expect(manualPreview).toContainText(run.bin.name);
    await expect(manualPreview).toContainText(run.manualBox);
    await page.getByRole("button", { name: "Confirm Inbound" }).click();
    const inboundCompletion = page.locator(".prototype-completion-card");
    await expect(inboundCompletion).toContainText("Inbound completed");
    await expect(inboundCompletion).toContainText("1 IMEIs imported");
    await expectDownload(
      page,
      page.getByRole("button", { name: "Download batch Excel" }),
      /\.xlsx$/
    );
    await expectDownload(
      page,
      page.getByRole("button", { name: "Download ZD220 label PDF" }),
      /\.pdf$/
    );

    let item = await readItem(run.manualImei);
    expect(item?.status).toBe("IN");
    expect(item?.device_id).toBe(run.bin.id);
    expect(item?.boxes?.bin_id).toBe(run.bin.id);
    expect(item?.boxes?.box_code).toBe(run.manualBox);

    const rejectedTransfer = await request.post("/api/transfer/confirm", {
      headers: { Authorization: `Bearer ${operatorToken}` },
      data: {
        operation_id: randomUUID(),
        box_codes: [run.manualBox, run.emptyBox],
        source_bin_id: run.bin.id,
        target_floor: "9",
      },
    });
    expect(rejectedTransfer.status()).toBe(400);
    expect((await readItem(run.manualImei))?.boxes?.floor).toBe("00");

    await page.goto("/transfer");
    await page.getByLabel("Transfer box codes").fill(run.manualBox);
    await page.getByLabel("Transfer source device").selectOption(run.bin.id);
    await page.getByLabel("Transfer destination floor").selectOption("1");
    await page.getByRole("button", { name: "Preview Transfer" }).click();
    await expect(page.getByText("Transfer Preview")).toBeVisible();
    await page.getByRole("button", { name: "Confirm Transfer" }).click();
    await expect(page.getByText("Transfer completed")).toBeVisible();

    item = await readItem(run.manualImei);
    expect(item?.boxes?.floor).toBe("1");

    await page.goto("/outbound");
    await page.getByLabel("Outbound shipment reference").fill(outboundReference);
    await page.getByLabel("Outbound IMEIs").fill(run.manualImei);
    await page.getByRole("button", { name: "Preview Outbound" }).click();
    await expect(page.getByText("Preview (manual)")).toBeVisible();
    await page.getByRole("button", { name: "Confirm Outbound" }).click();
    await expect(page.getByText("Device outbound completed")).toBeVisible();
    expect((await readItem(run.manualImei))?.status).toBe("OUT");
    const outboundRow = page.locator("#outbound-history tbody tr").filter({
      hasText: outboundReference,
    });
    await expect(outboundRow).toBeVisible();
    await expectDownload(
      page,
      outboundRow.getByRole("button", { name: "Download" }),
      /\.xlsx$/
    );

    await page.goto("/returns");
    await page.getByLabel("Return reference").fill(`E2E-RETURN-${run.stamp}`);
    await page.getByLabel("Return courier").selectOption("DHL");
    await page.getByLabel("Return country").selectOption("BE");
    await page.getByLabel("Customer").fill("E2E Customer");
    await page.getByLabel("SUR ID").fill(`SUR-${run.stamp}`);
    await page.getByLabel("Return status").selectOption("available");
    await expect(
      page.getByRole("combobox", { name: "Return device", exact: true })
    ).toHaveCount(0);
    await page.getByLabel("Return reason").selectOption("Other");
    await page.getByLabel("Return target box").fill(run.returnBox);
    await page.getByLabel("Return target floor").selectOption("00");
    await page
      .getByLabel("Returned IMEIs", { exact: true })
      .fill(run.manualImei);
    await page.getByRole("button", { name: "Preview Return" }).click();
    await expect(page.getByText("Return Preview")).toBeVisible();
    await expect(
      page.locator(".returns-preview-table tbody tr").filter({
        hasText: run.manualImei,
      })
    ).toContainText(run.bin.name);
    await expect(
      page.getByText("Valid", { exact: true }).locator("..").getByText("1")
    ).toBeVisible();
    await page.getByRole("button", { name: "Confirm Return" }).click();
    await expect(page.getByText("Return completed: 1 IMEIs added to stock.")).toBeVisible();
    const returnBatchRow = page.locator("#returns-history tbody tr").filter({
      hasText: `E2E-RETURN-${run.stamp}`,
    });
    await expect(returnBatchRow).toBeVisible();
    await expect(returnBatchRow).toContainText("1");
    await returnBatchRow.click();
    const returnBatchDialog = page.getByRole("dialog", {
      name: `E2E-RETURN-${run.stamp}`,
    });
    await expect(returnBatchDialog).toBeVisible();
    await expect(returnBatchDialog.getByText("E2E Customer")).toBeVisible();
    const returnDetailRow = returnBatchDialog.locator("tbody tr").filter({
      hasText: run.manualImei,
    });
    await expect(returnDetailRow).toContainText(run.bin.name);
    await expect(returnDetailRow).toContainText(run.returnBox);
    await returnBatchDialog
      .getByRole("button", { name: "Close return operation details" })
      .click();
    await expect(returnBatchDialog).toBeHidden();
    await expectDownload(
      page,
      page.getByRole("button", { name: "Detailed export" }),
      /\.xlsx$/
    );

    item = await readItem(run.manualImei);
    expect(item?.status).toBe("IN");
    expect(item?.boxes?.box_code).toBe(run.returnBox);

    await page.goto("/dashboard");
    await page.getByRole("button", { name: "IMEI Search" }).click();
    const imeiSearch = page.getByRole("dialog", { name: "IMEI Search" });
    await expect(imeiSearch).toBeVisible();
    await imeiSearch
      .getByLabel("IMEIs to search")
      .fill(`${run.manualImei}\n999999999999999`);
    await imeiSearch.getByRole("button", { name: "Search", exact: true }).click();
    await expect(imeiSearch.locator("tbody tr")).toHaveCount(2);

    const locatedRow = imeiSearch.locator("tbody tr").filter({
      hasText: run.manualImei,
    });
    await expect(locatedRow).toContainText(run.bin.name);
    await expect(locatedRow).toContainText(run.returnBox);
    await expect(locatedRow).toContainText("00");
    await expect(locatedRow).toContainText("IN");

    const missingRow = imeiSearch.locator("tbody tr").filter({
      hasText: "999999999999999",
    });
    await expect(missingRow).toContainText("Not found");
    await imeiSearch.getByRole("button", { name: "Close" }).click();
    await signOut(page);
  });

  test("imports spreadsheets and blocks an all-duplicate inbound without history", async ({ page, request }) => {
    const file = spreadsheetPath(`quicklink-${run.stamp}.xlsx`);
    const outboundFile = spreadsheetPath(`end-of-day-${run.stamp}.xlsx`);
    const outboundReference = `E2E-XLSX-OUT-${run.stamp}`;
    const duplicateReference = `E2E-XLSX-DUPLICATE-${run.stamp}`;
    createQuicklinkSpreadsheet(file);
    createEndOfDayDeviceSpreadsheet(outboundFile, run.spreadsheetImei);
    const operatorToken = await login(page, "operator");

    await page.goto("/inbound");
    await page.getByRole("button", { name: "Spreadsheet Import" }).click();
    await page.getByLabel("Inbound reference").fill(`E2E spreadsheet ${run.stamp}`);
    await page.getByLabel("Inbound spreadsheet vendor").selectOption("quicklink");
    await page.getByLabel("Inbound spreadsheet file").setInputFiles(file);
    await page.getByLabel("Inbound spreadsheet floor").selectOption("00");
    await page.getByRole("button", { name: "Preview Import" }).click();
    await expect(page.getByText("Preview: 1 boxes • 1 IMEIs")).toBeVisible();

    await page.getByRole("button", { name: "Confirm Inbound" }).click();
    await expect(page.getByRole("button", { name: "Download ZD220 label PDF" })).toBeVisible();
    await expectDownload(
      page,
      page.getByRole("button", { name: "Download batch Excel" }),
      /\.xlsx$/
    );
    await expectDownload(
      page,
      page.getByRole("button", { name: "Download ZD220 label PDF" }),
      /\.pdf$/
    );
    expect((await readItem(run.spreadsheetImei))?.status).toBe("IN");

    await page.goto("/inbound");
    await page.getByRole("button", { name: "Spreadsheet Import" }).click();
    await page.getByLabel("Inbound reference").fill(duplicateReference);
    await page.getByLabel("Inbound spreadsheet vendor").selectOption("quicklink");
    await page.getByLabel("Inbound spreadsheet file").setInputFiles(file);
    await page.getByLabel("Inbound spreadsheet floor").selectOption("00");
    await page.getByRole("button", { name: "Preview Import" }).click();
    await expect(page.getByText("Import blocked — already in stock")).toBeVisible();
    await expect(page.getByText(/All 1 IMEI from this spreadsheet already exists in stock/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Already in stock" })).toBeDisabled();

    const duplicateResponse = await request.post("/api/inbound/confirm", {
      headers: { Authorization: `Bearer ${operatorToken}` },
      data: {
        labels: [
          {
            device_id: run.bin.id,
            box_no: run.spreadsheetBox,
            floor: "00",
            imeis: [run.spreadsheetImei],
          },
        ],
        vendor: "quicklink",
        shipment_ref: duplicateReference,
      },
    });
    expect(duplicateResponse.status()).toBe(409);
    const duplicateBody = await duplicateResponse.json();
    expect(duplicateBody.code).toBe("ALL_IMEIS_ALREADY_IN_STOCK");
    expect(duplicateBody.totals.inserted_imeis).toBe(0);
    expect(await countInboundBatchesByReference(duplicateReference)).toBe(0);

    await page.goto("/outbound");
    await page.getByRole("button", { name: "End-of-Day Report" }).click();
    await page.getByLabel("Outbound shipment reference").fill(outboundReference);
    await page.getByLabel("Outbound spreadsheet file").setInputFiles(outboundFile);
    await page.getByRole("button", { name: "Preview Spreadsheet" }).click();
    await expect(page.getByText("Preview (excel)")).toBeVisible();
    await page.getByRole("button", { name: "Confirm Outbound" }).click();
    await expect(page.getByText("Device outbound completed")).toBeVisible();
    expect((await readItem(run.spreadsheetImei))?.status).toBe("OUT");
    const outboundRow = page.locator("#outbound-history tbody tr").filter({
      hasText: outboundReference,
    });
    await expect(outboundRow).toBeVisible();
    await expectDownload(
      page,
      outboundRow.getByRole("button", { name: "Download" }),
      /\.xlsx$/
    );
    await signOut(page);
  });

  test("records damaged, disposed and unprocessed returns without changing stock", async ({
    page,
    request,
  }) => {
    const itemBefore = await readItem(run.spreadsheetImei);
    expect(itemBefore?.status).toBe("OUT");
    const returnReferences: string[] = [];
    const operationIds: string[] = [];
    const deviceByReference = new Map<string, string>();

    await login(page, "operator");
    await page.goto("/returns");
    await page.getByLabel("Return status").selectOption("damaged");
    const deviceSearch = page.getByLabel("Return device", { exact: true });
    await expect(deviceSearch).toBeVisible();
    await deviceSearch.fill("FMB64");
    await deviceSearch.fill("FMB641");
    await expect(deviceSearch).toHaveValue("FMB641");
    await page.getByRole("button", { name: "+ Add another device" }).click();
    await page.getByLabel("Return device 2").fill("LMU2640");
    await page
      .getByLabel("Returned IMEIs", { exact: true })
      .fill(run.manualImei);
    await page.getByLabel("Returned IMEIs 2").fill(run.spreadsheetImei);
    await expect(page.getByText("1 scanned")).toHaveCount(2);
    await page.getByLabel("Return status").selectOption("available");
    await expect(page.getByLabel("Return device", { exact: true })).toHaveCount(0);
    await signOut(page);
    const operatorToken = await accessTokenFor(run.users.operator);

    const multiDeviceOperationId = randomUUID();
    const multiDeviceResponse = await request.post("/api/returns/confirm", {
      headers: { Authorization: `Bearer ${operatorToken}` },
      data: {
        operation_id: multiDeviceOperationId,
        items: [
          {
            imei: run.multiDeviceReturnImeis[0],
            reported_device: "FMB641",
          },
          {
            imei: run.multiDeviceReturnImeis[1],
            reported_device: "LMU2640",
          },
        ],
        target_box: null,
        target_floor: null,
        return_ref: `E2E-MULTI-DEVICE-${run.stamp}`,
        return_reason: "Returned device",
        return_status: "damaged",
        courier: "DHL",
        country_code: "BE",
        customer: "E2E Multi Device Customer",
        sur_id: `SUR-MULTI-${run.stamp}`,
      },
    });
    expect(multiDeviceResponse.status()).toBe(200);
    expect(await multiDeviceResponse.json()).toMatchObject({
      recorded: 2,
      logged_only: 2,
      device_count: 2,
      reported_device: null,
    });
    const multiDeviceRecords = await readReturnRecords(multiDeviceOperationId);
    expect(multiDeviceRecords).toHaveLength(2);
    expect(
      multiDeviceRecords.map((record) => record.reported_device).sort()
    ).toEqual(["FMB641", "LMU2640"]);
    expect(
      multiDeviceRecords.map((record) => record.imei).sort()
    ).toEqual([...run.multiDeviceReturnImeis].sort());

    for (const [index, returnStatus] of [
      "damaged",
      "disposed",
      "returned_unprocessed",
    ].entries()) {
      const operationId = randomUUID();
      operationIds.push(operationId);
      const returnReference = `E2E-NO-STOCK-${index}-${run.stamp}`;
      const reportedDevice =
        index === 0 ? "FMB640" : index === 1 ? "GL50B" : "Badai";
      returnReferences.push(returnReference);
      deviceByReference.set(returnReference, reportedDevice);
      const response = await request.post("/api/returns/confirm", {
        headers: { Authorization: `Bearer ${operatorToken}` },
        data: {
          operation_id: operationId,
          items: [{ item_id: itemBefore?.item_id }],
          target_box: null,
          target_floor: null,
          return_ref: returnReference,
          return_reason: "Service/Installation issues",
          return_status: returnStatus,
          courier: index === 0 ? "DHL" : "EASYPOST",
          country_code: "BE",
          customer: "E2E No Stock Customer",
          sur_id: `SUR-NO-STOCK-${index}-${run.stamp}`,
          reported_device: reportedDevice,
        },
      });

      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({
        recorded: 1,
        added_to_stock: 0,
        logged_only: 1,
        return_status: returnStatus,
      });
      expect((await readItem(run.spreadsheetImei))?.status).toBe("OUT");

      const record = await readReturnRecord(operationId);
      expect(record).toMatchObject({
        item_id: itemBefore?.item_id,
        imei: run.spreadsheetImei,
        device_id: run.bin.id,
        reported_device: reportedDevice,
        return_status: returnStatus,
        target_box: null,
        target_floor: null,
        stock_action: "no_stock_change",
      });
    }

    const exportResponse = await request.get("/api/returns/export", {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    expect(exportResponse.status()).toBe(200);
    expect(exportResponse.headers()["content-disposition"]).toContain(
      "stockpro_returns_export.xlsx"
    );

    const workbook = XLSX.read(await exportResponse.body(), { type: "buffer" });
    const worksheet = workbook.Sheets[workbook.SheetNames[0]];
    const exportRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(
      worksheet,
      { defval: "" }
    );
    const noStockRows = exportRows.filter((row) =>
      returnReferences.includes(String(row["Return reference"]))
    );

    expect(noStockRows).toHaveLength(3);
    expect(noStockRows.map((row) => row.Status).sort()).toEqual([
      "Damaged",
      "Disposed",
      "Returned — Unprocessed",
    ]);
    for (const row of noStockRows) {
      expect(row["Return date & time"]).toBeTruthy();
      expect(row["SUR ID"]).toContain("SUR-NO-STOCK-");
      expect(row.Customer).toBe("E2E No Stock Customer");
      expect(["DHL", "EasyPost"]).toContain(row.Courier);
      expect(row.Country).toBe("🇧🇪 Belgium");
      expect(row.Device).toBe(
        deviceByReference.get(String(row["Return reference"]))
      );
      expect(String(row.IMEI)).toBe(run.spreadsheetImei);
      expect(row["Target location"]).toBe("");
      expect(row["Stock action"]).toBe("No stock change");
    }

    const templateResponse = await request.get(
      "/api/returns/template-export",
      { headers: { Authorization: `Bearer ${operatorToken}` } }
    );
    expect(templateResponse.status()).toBe(200);
    expect(templateResponse.headers()["content-disposition"]).toContain(
      "multi-device-returns-"
    );
    const templateWorkbook = XLSX.read(await templateResponse.body(), {
      type: "buffer",
    });
    const templateRows = XLSX.utils.sheet_to_json<string[]>(
      templateWorkbook.Sheets[templateWorkbook.SheetNames[0]],
      { header: 1, defval: "", raw: false }
    );
    expect(templateRows[0]).toEqual([
      "RETURN REASON",
      "RETURNED",
      "DAMAGED",
      "DISPOSED",
      "LOST",
      "MANUFACTURER",
      "RETURNED_UNPROCESSED",
      "IN_TRANSIT",
      "GRADE_A_UNPROCESSED",
      "GRADE_B_UNPROCESSED",
      "GRADE_C_UNPROCESSED",
      "GRADE_D",
      "GRADE_W",
    ]);
    expect(
      templateRows
        .slice(1)
        .some(
          (row) =>
            row[0] === "Service/Installation issues" &&
            row[2] === run.spreadsheetImei
        )
    ).toBe(true);
    expect(
      templateRows
        .slice(1)
        .some(
          (row) =>
            row[0] === "Service/Installation issues" &&
            row[3] === run.spreadsheetImei
        )
    ).toBe(true);
    expect(
      templateRows
        .slice(1)
        .some(
          (row) =>
            row[0] === "Service/Installation issues" &&
            row[6] === run.spreadsheetImei
        )
    ).toBe(true);

    const noNewReturns = await request.get("/api/returns/template-export", {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    expect(noNewReturns.status()).toBe(409);
    expect((await noNewReturns.json()).error).toContain("No new returns");

    const operationResponse = await request.get(
      `/api/returns/template-export?operation_id=${operationIds[1]}`,
      { headers: { Authorization: `Bearer ${operatorToken}` } }
    );
    expect(operationResponse.status()).toBe(200);
    const operationWorkbook = XLSX.read(await operationResponse.body(), {
      type: "buffer",
    });
    const operationRows = XLSX.utils.sheet_to_json<string[]>(
      operationWorkbook.Sheets[operationWorkbook.SheetNames[0]],
      { header: 1, defval: "", raw: false }
    );
    expect(operationRows[1][0]).toBe("Service/Installation issues");
    expect(operationRows[1][3]).toBe(run.spreadsheetImei);
    expect(operationRows[1][1]).toBe("");
    expect(operationRows[1][2]).toBe("");
    expect(operationRows[1][6]).toBe("");
  });

  test("binds return state and audit to canonical item metadata", async ({ request }) => {
    const itemBefore = await readItem(run.spreadsheetImei);
    expect(itemBefore?.status).toBe("OUT");

    const alternateBinId = run.alternateBin.id;
    const fakeImei = "111111111111111";
    const operationId = randomUUID();
    const operatorToken = await accessTokenFor(run.users.operator);
    const response = await request.post("/api/returns/confirm", {
      headers: { Authorization: `Bearer ${operatorToken}` },
      data: {
        operation_id: operationId,
        items: [
          {
            item_id: itemBefore?.item_id,
            imei: fakeImei,
            device_id: alternateBinId,
          },
        ],
        target_box: run.securityReturnBox,
        target_floor: "00",
        return_ref: `E2E-SECURITY-RETURN-${run.stamp}`,
        return_reason: "Other",
        return_status: "available",
        courier: "EASYPOST",
        country_code: "NL",
        customer: "E2E Security Customer",
        sur_id: `SUR-SECURITY-${run.stamp}`,
        reported_device: "Badai",
      },
    });

    expect(response.status()).toBe(200);
    expect((await response.json()).returned).toBe(1);

    const itemAfter = await readItem(run.spreadsheetImei);
    expect(itemAfter?.status).toBe("IN");
    expect(itemAfter?.device_id).toBe(run.bin.id);
    expect(itemAfter?.boxes?.box_code).toBe(run.securityReturnBox);

    const movement = await readReturnMovement(operationId);
    expect(movement.item_id).toBe(itemBefore?.item_id);
    expect(movement.imei).toBe(run.spreadsheetImei);
    expect(movement.imei).not.toBe(fakeImei);
    expect(movement.device_id).toBe(run.bin.id);
    expect(movement.device_id).not.toBe(alternateBinId);

    const record = await readReturnRecord(operationId);
    expect(record).toMatchObject({
      item_id: itemBefore?.item_id,
      imei: run.spreadsheetImei,
      device_id: run.bin.id,
      reported_device: run.bin.name,
      return_status: "available",
      courier: "EASYPOST",
      country_code: "NL",
      customer: "E2E Security Customer",
      target_box: run.securityReturnBox,
      target_floor: "00",
      stock_action: "added_to_stock",
    });
  });

  test("no longer serves the removed legacy inventory mutations", async ({ request }) => {
    const operatorToken = await accessTokenFor(run.users.operator);
    const itemBefore = await readItem(run.manualImei);
    expect(itemBefore?.status).toBe("IN");

    const outboundResponse = await request.post("/api/outbound", {
      headers: { Authorization: `Bearer ${operatorToken}` },
      data: {
        imei: run.manualImei,
        shipment_ref: `E2E-LEGACY-${run.stamp}`,
      },
    });
    // The routes are deleted: an authorized user gets 404, anyone else 403.
    expect([403, 404]).toContain(outboundResponse.status());

    const transferResponse = await request.post("/api/transfer/box", {
      headers: { Authorization: `Bearer ${operatorToken}` },
      data: {
        box_code: run.manualBox,
        source_bin_id: run.bin.id,
        target_floor: "6",
      },
    });
    expect([403, 404]).toContain(transferResponse.status());

    expect((await readItem(run.manualImei))?.status).toBe("IN");
  });

  test("processes manual, explicit spreadsheet and automatic IMEI accessory outbound", async ({ page }) => {
    const explicitFile = spreadsheetPath(`accessories-explicit-${run.stamp}.xlsx`);
    const automaticFile = spreadsheetPath(`accessories-automatic-${run.stamp}.xlsx`);
    createAccessorySpreadsheet(explicitFile);
    createAutomaticAccessorySpreadsheet(automaticFile);
    await login(page, "operator");
    await page.goto("/accessories");

    await page.getByLabel("Accessory shipment reference").fill(`E2E-ACC-${run.stamp}`);
    await page.getByLabel("Accessory line 1").selectOption(run.accessory.id);
    await page.getByLabel("Accessory quantity 1").fill("2");
    await page.getByRole("button", { name: "Preview Outbound" }).click();
    const accessoryPreview = page.locator(
      ".accessories-process-grid .accessory-inline-preview"
    );
    const confirmAccessoryOutbound = accessoryPreview.getByRole("button", {
      name: "Confirm & Deduct",
    });
    await expect(confirmAccessoryOutbound).toBeVisible();
    await expect(accessoryPreview).toContainText(run.accessory.name);
    await confirmAccessoryOutbound.click();
    await expect(page.getByText("Accessory outbound completed")).toBeVisible();
    expect(await readAccessoryStock(run.accessory.id)).toBe(8);

    await page.getByRole("button", { name: "Spreadsheet" }).click();
    await page.getByLabel("Accessory shipment reference").fill(`E2E-ACC-XLSX-${run.stamp}`);
    await page.getByLabel("Accessory spreadsheet file").setInputFiles(explicitFile);
    await page.getByRole("button", { name: "Preview Spreadsheet" }).click();
    await expect(confirmAccessoryOutbound).toBeVisible();
    await confirmAccessoryOutbound.click();
    await expect(page.getByText("Accessory outbound completed")).toBeVisible();
    expect(await readAccessoryStock(run.accessory.id)).toBe(7);

    await page.getByLabel("Accessory shipment reference").fill(`E2E-ACC-AUTO-${run.stamp}`);
    await page.getByLabel("Accessory spreadsheet file").setInputFiles(automaticFile);
    await page.getByRole("button", { name: "Preview Spreadsheet" }).click();
    await expect(confirmAccessoryOutbound).toBeVisible();
    await expect(
      accessoryPreview.getByRole("cell", { name: run.accessory.name })
    ).toBeVisible();
    await confirmAccessoryOutbound.click();
    await expect(page.getByText("Accessory outbound completed")).toBeVisible();
    expect(await readAccessoryStock(run.accessory.id)).toBe(6);
    await signOut(page);
  });

  test("serializes concurrent accessory outbound and replays one operation safely", async ({
    request,
  }) => {
    const operatorToken = await accessTokenFor(run.users.operator);
    const operationIds = [randomUUID(), randomUUID()];
    const initialStock = await readAccessoryStock(run.accessory.id);
    const requestedQuantity = Math.floor(initialStock / 2) + 1;
    const command = (operationId: string) =>
      request.post("/api/accessories/outbound/manual", {
        headers: { Authorization: `Bearer ${operatorToken}` },
        data: {
          operation_id: operationId,
          shipment_ref: `E2E-CONCURRENT-${run.stamp}`,
          lines: [
            {
              accessory_id: run.accessory.id,
              qty: requestedQuantity,
            },
          ],
          preview: "0",
        },
      });

    const responses = await Promise.all(operationIds.map(command));
    expect(responses.map((response) => response.status()).sort()).toEqual([
      200,
      400,
    ]);
    expect(await readAccessoryStock(run.accessory.id)).toBe(
      initialStock - requestedQuantity
    );
    expect(await countAccessoryMovements(operationIds)).toBe(1);

    const successfulOperation =
      operationIds[responses.findIndex((response) => response.status() === 200)];
    const replay = await command(successfulOperation);
    expect(replay.status()).toBe(200);
    expect(await readAccessoryStock(run.accessory.id)).toBe(
      initialStock - requestedQuantity
    );
    expect(await countAccessoryMovements(operationIds)).toBe(1);
  });

  test("exports valid workbooks and reports low device, accessory and packaging stock", async ({
    page,
    request,
  }) => {
    const operatorToken = await login(page, "operator");

    await expectDownload(
      page,
      page.getByRole("button", { name: "Export Stock" }),
      /\.xlsx$/
    );
    await expectDownload(
      page,
      page.getByRole("button", { name: "Export Count Sheet" }),
      /\.xlsx$/
    );
    await expectDownload(
      page,
      page.getByRole("button", { name: "Export Accessories" }),
      /\.xlsx$/
    );

    const authorization = { Authorization: `Bearer ${operatorToken}` };
    const stockResponse = await request.get("/api/dashboard/export", {
      headers: authorization,
    });
    expect(stockResponse.status()).toBe(200);
    expect(stockResponse.headers()["content-type"]).toContain(
      "spreadsheetml.sheet"
    );
    const stockWorkbook = XLSX.read(await stockResponse.body(), {
      type: "buffer",
    });
    expect(stockWorkbook.SheetNames).toEqual(["Stock"]);
    expect(
      XLSX.utils.sheet_to_json(stockWorkbook.Sheets.Stock, {
        header: 1,
      })[0]
    ).toEqual(["floor", "device", "box_code", "imei"]);

    const countResponse = await request.get(
      "/api/dashboard/export-count-sheet",
      { headers: authorization }
    );
    expect(countResponse.status()).toBe(200);
    const countWorkbook = XLSX.read(await countResponse.body(), {
      type: "buffer",
    });
    expect(countWorkbook.SheetNames[0]).toBe("Summary");
    expect(countWorkbook.SheetNames).toContain(run.bin.name.slice(0, 31));

    const accessoryResponse = await request.get("/api/accessories/export", {
      headers: authorization,
    });
    expect(accessoryResponse.status()).toBe(200);
    const accessoryWorkbook = XLSX.read(await accessoryResponse.body(), {
      type: "buffer",
    });
    expect(accessoryWorkbook.SheetNames).toEqual(["Accessories Stock"]);
    expect(
      XLSX.utils.sheet_to_json(
        accessoryWorkbook.Sheets["Accessories Stock"],
        { header: 1 }
      )[0]
    ).toEqual(["Accessory", "Stock", "Minimum stock", "Status"]);

    await page.getByPlaceholder("Search device…").fill(run.bin.name);
    const deviceRow = page.locator(".device-table tbody tr").filter({ hasText: run.bin.name });
    await expect(deviceRow).toContainText("▼ LOW");

    await expect(page.locator("#dashboard-stock-attention")).toHaveCount(0);
    const stockAlertTrigger = page.getByRole("button", {
      name: "View stock alert overview",
    });
    await expect(stockAlertTrigger).toContainText("Devices");
    await expect(stockAlertTrigger).toContainText("Accessories");
    await stockAlertTrigger.click();
    const stockAlertDialog = page.getByRole("dialog", {
      name: "Stock alert overview",
    });
    await expect(stockAlertDialog).toContainText(run.bin.name);
    await expect(stockAlertDialog).toContainText(run.accessory.name);
    await expect(stockAlertDialog).toContainText(run.lowPackaging.name);
    await stockAlertDialog.getByRole("button", { name: "Close" }).click();
    await expect(stockAlertDialog).toBeHidden();

    await page.getByRole("button", { name: "Packages", exact: true }).click();
    await page.getByPlaceholder("Search accessory…").fill(run.okPackaging.name);
    const packageRow = page.locator(".accessory-table tbody tr").filter({
      hasText: run.okPackaging.name,
    });
    await expect(packageRow).toContainText(run.okPackaging.code);
    await expect(packageRow).toContainText("60 × 40 × 40 cm");
    await expect(packageRow).toContainText("500");
    await expect(packageRow).toContainText("200");
    await expect(packageRow).toContainText("OK");

    await page.getByPlaceholder("Search accessory…").fill("");
    await page.getByRole("button", { name: "All", exact: true }).click();

    await page.getByPlaceholder("Search accessory…").fill(run.accessory.name);
    const accessoryRow = page.locator(".accessory-table tbody tr").filter({
      hasText: run.accessory.name,
    });
    await expect(accessoryRow).toContainText("▼ LOW");
    await signOut(page);
  });

  test("previews, confirms, exports, blocks duplicates and undoes daily dispatch packaging", async ({
    page,
  }) => {
    const path = spreadsheetPath(`daily-dispatch-${run.stamp}.xlsx`);
    const ecan02Path = spreadsheetPath(`daily-dispatch-ecan02-${run.stamp}.xlsx`);
    const learnedPath = spreadsheetPath(
      `daily-dispatch-learned-${run.stamp}.xlsx`
    );
    createDispatchPlanningSpreadsheet(path);
    createEcan02DispatchPlanningSpreadsheet(ecan02Path);
    createDispatchPlanningSpreadsheet(
      learnedPath,
      `E2E-LEARNED-${run.stamp}`
    );

    await login(page, "operator");
    await page.goto("/dispatch-planning");
    await expect(
      page.getByRole("heading", { name: "Dispatch Planning" })
    ).toBeVisible();
    expect(await readPackagingStock(run.dispatchPackaging.id)).toBe(5);
    expect(await readPackagingStock(run.dispatchAlternatePackaging.id)).toBe(5);
    expect(
      await readAccessoryStock(run.dispatchPackagingLegacyAccessory.id)
    ).toBe(5);

    await page.locator('input[type="file"]').setInputFiles(ecan02Path);
    await page.getByRole("button", { name: "Preview Packaging" }).click();
    await expect(page.getByText("Preview ready — stock unchanged")).toBeVisible();
    await expect(page.locator("strong").filter({ hasText: /^1 × FMB140$/ })).toBeVisible();
    await expect(
      page
        .locator("strong")
        .filter({ hasText: /^1 × Teltonika Contactless CAN - ECAN02$/ })
    ).toBeVisible();
    await expect(
      page.getByRole("button", {
        name: "Download vehicle labels for all orders — Word (1)",
      })
    ).toBeVisible();
    // The planning state reloads just after the preview; wait for it so
    // Clear Preview asks to end today's planning.
    await expect(page.locator(".dispatch-plan-banner.is-mine")).toBeVisible();
    await page.getByRole("button", { name: "Clear Preview" }).click();
    await page
      .getByRole("dialog", { name: "Clear the preview and end today's planning?" })
      .getByRole("button", { name: "End planning" })
      .click();
    await expect(page.getByText("Preview cleared — planning ended")).toBeVisible();

    await page.locator('input[type="file"]').setInputFiles(path);
    await page.getByRole("button", { name: "Preview Packaging" }).click();
    await expect(page.getByText("Preview ready — stock unchanged")).toBeVisible();
    await expect(page.getByText("Automatic rule", { exact: true })).toBeVisible();
    await expect(
      page.locator("strong").filter({ hasText: /^1 × Atom Install Guide$/ })
    ).toBeVisible();
    await expect(
      page.getByLabel(`Package for order E2E-${run.stamp}`)
    ).toHaveValue(run.dispatchPackaging.id);
    await expect(
      page
        .locator(".dispatch-package-dimensions")
        .getByText(`${run.dispatchPackaging.code} · 10 × 9 × 2 cm`, {
          exact: true,
        })
    ).toBeVisible();
    await expect(page.getByText(`E2E-${run.stamp}`).first()).toBeVisible();
    await expectDownload(
      page,
      page.getByRole("button", {
        name: "Download vehicle labels for all orders — Word (1)",
      }),
      /vehicle-registration-labels-L4731\.docx$/
    );
    const orderSearch = page.getByLabel("Search dispatch orders");
    await orderSearch.fill("definitely-not-a-dispatch-order");
    await expect(page.getByText("No orders match this search.")).toBeVisible();
    await orderSearch.fill(`E2E-${run.stamp}`);
    await expect(
      page.getByLabel(`Package for order E2E-${run.stamp}`)
    ).toBeVisible();
    await orderSearch.fill("");
    expect(await readPackagingStock(run.dispatchPackaging.id)).toBe(5);
    expect(await readAccessoryStock(run.dispatchRuleAccessory.id)).toBe(10);

    await page
      .getByLabel(`Package for order E2E-${run.stamp}`)
      .selectOption(run.dispatchAlternatePackaging.id);
    await expect(page.getByText("Packaging adjusted")).toBeVisible();
    await expect(
      page.getByText("Adjusted — learned after confirmation")
    ).toBeVisible();
    await expect(
      page.getByLabel(`Package for order E2E-${run.stamp}`)
    ).toHaveValue(run.dispatchAlternatePackaging.id);
    await expect(
      page
        .locator(".dispatch-package-dimensions")
        .getByText(
          `${run.dispatchAlternatePackaging.code} · 12 × 10 × 3 cm`,
          { exact: true }
        )
    ).toBeVisible();

    await page
      .getByRole("button", { name: "Confirm & Deduct Packaging" })
      .click();
    await page
      .getByRole("dialog", { name: "Confirm daily dispatch?" })
      .getByRole("button", { name: "Confirm & Deduct" })
      .click();
    await expect(page.getByText("Daily dispatch confirmed")).toBeVisible();
    expect(await readPackagingStock(run.dispatchPackaging.id)).toBe(5);
    expect(await readPackagingStock(run.dispatchAlternatePackaging.id)).toBe(4);
    expect(
      await readAccessoryStock(run.dispatchPackagingLegacyAccessory.id)
    ).toBe(4);
    expect(await readAccessoryStock(run.dispatchRuleAccessory.id)).toBe(10);

    const historyRow = page
      .locator(".dispatch-history-scroll tbody tr")
      .filter({ hasText: `daily-dispatch-${run.stamp}.xlsx` });
    await expect(historyRow).toContainText("CONFIRMED");
    await expectDownload(
      page,
      historyRow.getByRole("button", { name: "Download" }),
      /dispatch-daily-dispatch-/i
    );

    await page.locator('input[type="file"]').setInputFiles(learnedPath);
    await page.getByRole("button", { name: "Preview Packaging" }).click();
    await expect(page.getByText("Preview ready — stock unchanged")).toBeVisible();
    await expect(
      page.getByLabel(`Package for order E2E-LEARNED-${run.stamp}`)
    ).toHaveValue(run.dispatchAlternatePackaging.id);
    await expect(page.getByText("Learned from 1 confirmed choice")).toBeVisible();
    // The planning state reloads just after the preview; wait for it so
    // Clear Preview asks to end today's planning.
    await expect(page.locator(".dispatch-plan-banner.is-mine")).toBeVisible();
    await page.getByRole("button", { name: "Clear Preview" }).click();
    await page
      .getByRole("dialog", { name: "Clear the preview and end today's planning?" })
      .getByRole("button", { name: "End planning" })
      .click();
    await expect(page.getByText("Preview cleared — planning ended")).toBeVisible();

    await page.locator('input[type="file"]').setInputFiles(path);
    await page.getByRole("button", { name: "Preview Packaging" }).click();
    await expect(
      page.getByText("Nothing new to deduct", { exact: true })
    ).toBeVisible();
    expect(await readPackagingStock(run.dispatchAlternatePackaging.id)).toBe(4);

    await historyRow.getByRole("button", { name: "Undo" }).click();
    await page
      .getByRole("dialog", { name: "Undo this dispatch batch?" })
      .getByRole("button", { name: "Undo & Restore Stock" })
      .click();
    await expect(page.getByText("Dispatch batch undone")).toBeVisible();
    expect(await readPackagingStock(run.dispatchPackaging.id)).toBe(5);
    expect(await readPackagingStock(run.dispatchAlternatePackaging.id)).toBe(5);
    expect(
      await readAccessoryStock(run.dispatchPackagingLegacyAccessory.id)
    ).toBe(5);
    await expect(historyRow).toContainText("UNDONE");
    await signOut(page);
  });

  test("manages inventory rules, supply lifecycles and label outputs", async ({ page, request }) => {
    const operatorToken = await login(page, "operator");

    await page.goto("/bins");
    const existingBinRow = page.getByRole("row").filter({ hasText: run.bin.name });
    await expect(existingBinRow).toBeVisible();
    await existingBinRow.getByRole("button", { name: "Accessory Rules" }).click();
    await expect(
      page.getByText(`Automatic Accessory Rules for ${run.bin.name}`)
    ).toBeVisible();
    await expect(
      page.locator(".prototype-rules-layout tbody tr").filter({ hasText: run.accessory.name })
    ).toContainText("1");

    await page.getByRole("tab", { name: /Device Bins/ }).click();
    await page.getByPlaceholder("New device bin").fill(run.uiBinName);
    await page.getByRole("button", { name: "Add Bin" }).click();
    const binRow = page.getByRole("row", { name: new RegExp(run.uiBinName) });
    await expect(binRow).toBeVisible();
    await binRow.getByRole("button", { name: "Delete" }).click();
    await page
      .getByRole("dialog", { name: "Delete inventory setup item?" })
      .getByRole("button", { name: "Delete" })
      .click();
    await expect(binRow).toHaveCount(0);

    await page.getByRole("tab", { name: /Packaging Inventory/ }).click();
    await expect(page.getByRole("heading", { name: "Packaging Formats" })).toBeVisible();
    await page.getByRole("button", { name: "+ New Packaging Format" }).click();
    const packagingDialog = page.getByRole("dialog", {
      name: "New Packaging Format",
    });
    await packagingDialog.getByLabel("Name").fill(run.packaging.name);
    await packagingDialog.getByLabel("Code").fill(run.packaging.code);
    await packagingDialog.getByLabel("Type").selectOption("BOX");
    await packagingDialog.getByLabel("Length").fill("20");
    await packagingDialog.getByLabel("Width").fill("10");
    await packagingDialog.getByLabel("Height").fill("5");
    await packagingDialog.getByLabel("Initial stock").fill("7");
    await packagingDialog.getByLabel("Minimum stock alert").fill("2");
    await packagingDialog
      .getByRole("button", { name: "Save Packaging Format" })
      .click();
    await expect(page.getByText("Packaging format created")).toBeVisible();

    const packagingRow = page.locator(".packaging-table tbody tr").filter({
      hasText: run.packaging.code,
    });
    await expect(packagingRow).toContainText(run.packaging.name);
    await expect(packagingRow).toContainText("20 × 10 × 5 cm");
    await expect(packagingRow).toContainText("7");
    await expect(packagingRow).toContainText("2");
    await expect(packagingRow.getByRole("button")).toHaveCount(2);

    await packagingRow.getByRole("button", { name: "Edit" }).click();
    const editPackagingDialog = page.getByRole("dialog", {
      name: "Edit Packaging Format",
    });
    await editPackagingDialog.getByLabel("Height").fill("6");
    await editPackagingDialog.getByLabel("On-hand stock").fill("9");
    await editPackagingDialog.getByLabel("Minimum stock alert").fill("3");
    await editPackagingDialog
      .getByRole("button", { name: "Save Packaging Format" })
      .click();
    await expect(page.getByText("Packaging format updated")).toBeVisible();
    await expect(packagingRow).toContainText("20 × 10 × 6 cm");
    await expect(packagingRow).toContainText("9");
    await expect(packagingRow).toContainText("3");

    await packagingRow.getByRole("button", { name: "Deactivate" }).click();
    await expect(packagingRow).toContainText("Inactive");
    await packagingRow.getByRole("button", { name: "Activate" }).click();
    await expect(packagingRow).toContainText("Active");

    await page.goto("/supply");
    const supplySearch = page.getByPlaceholder("Search order or tracking…");

    async function createSupply(product: string, comment: string) {
      await supplySearch.fill("");
      await page.getByRole("button", { name: "+ New Order" }).click();
      await page.getByLabel("Supply origin office").selectOption("UK");
      await page.getByLabel("Supply destination office").selectOption("BE");
      await page.getByLabel("Supply item 1 type").selectOption("DEVICE");
      await page.getByLabel("Supply item 1 product").fill(product);
      await page.getByLabel("Supply item 1 quantity").fill("3");
      await page.getByPlaceholder("Optional comment").fill(comment);
      await page.getByRole("button", { name: "Create Supply Order" }).click();
      await supplySearch.fill(product);
      const row = page.getByRole("row").filter({ hasText: product });
      await expect(row).toBeVisible();
      return row;
    }

    async function updateSupplyStatus(
      product: string,
      status: "SHIPPED" | "RECEIVED" | "IMPORTED" | "FAILED",
      tracking?: string
    ) {
      await supplySearch.fill(product);
      const row = page.getByRole("row").filter({ hasText: product });
      await row.getByRole("button", { name: "Edit" }).click();
      const modal = page.locator(".fixed.inset-0.z-\\[80\\]");
      await modal.locator("select").nth(2).selectOption(status);
      if (tracking) {
        await modal.getByPlaceholder("Tracking number").fill(tracking);
      }
      if (status === "FAILED") {
        await modal.getByPlaceholder("Reason for failure").fill("E2E validation failure");
      }
      await modal.getByRole("button", { name: "Save Changes" }).click();
      if (status === "IMPORTED") {
        await page.getByRole("button", { name: "Mark as Imported" }).click();
      }
      await expect(row).toContainText(status);
    }

    await createSupply(run.bin.name, `E2E supply ${run.stamp}`);
    await expectDownload(
      page,
      page.getByRole("button", { name: "Export Excel" }),
      /\.xlsx$/
    );
    await updateSupplyStatus(run.bin.name, "SHIPPED", `TRACK-${run.stamp}`);
    await updateSupplyStatus(run.bin.name, "RECEIVED");
    await updateSupplyStatus(run.bin.name, "IMPORTED");

    const importedSupply = await readSupplyForProduct(run.bin.name);
    expect(importedSupply?.status).toBe("IMPORTED");
    const terminalDelete = await request.delete("/api/supply/delete", {
      headers: { Authorization: `Bearer ${operatorToken}` },
      data: {
        operation_id: randomUUID(),
        id: importedSupply?.id,
      },
    });
    expect(terminalDelete.status()).toBe(400);
    expect((await readSupplyForProduct(run.bin.name))?.status).toBe("IMPORTED");

    const deleteProduct = `${run.bin.name}-DELETE`;
    const deleteRow = await createSupply(deleteProduct, `E2E delete ${run.stamp}`);
    await deleteRow.getByRole("button", { name: "Delete" }).click();
    await page.locator(".fixed.inset-0.z-\\[90\\]").getByRole("button", { name: "Delete" }).click();
    await expect(deleteRow).toHaveCount(0);

    const failedProduct = `${run.bin.name}-FAILED`;
    await createSupply(failedProduct, `E2E failure ${run.stamp}`);
    await updateSupplyStatus(failedProduct, "FAILED");

    await page.goto("/labels");
    await page.getByLabel("Label 1 inventory bin").selectOption(run.bin.id);
    await page.getByLabel("Label 1 box number").fill(run.returnBox);
    await page.getByLabel("Label 1 IMEIs").fill(run.manualImei);
    await expectDownload(
      page,
      page.getByRole("button", { name: /Download all labels — PDF/ }),
      /\.pdf$/
    );
    await signOut(page);
  });

  test("runs normal and corrected NRD sessions with personal and admin exports", async ({ page }) => {
    await login(page, "operator");
    await page.goto("/nrd");
    const monthSelect = page.getByLabel("NRD reporting month");
    await expect(monthSelect).toBeVisible();
    await expect(monthSelect.locator("option")).toHaveCount(60);
    const previousMonthHistory = page.waitForResponse((response) =>
      response.url().includes("/api/nrd/history") &&
      response.url().includes(`period_month=${reportingMonth(1)}`)
    );
    await monthSelect.selectOption(reportingMonth(1));
    await previousMonthHistory;
    await expect(monthSelect).toHaveValue(reportingMonth(1));
    await monthSelect.selectOption(reportingMonth(0));
    await expect(monthSelect).toHaveValue(reportingMonth(0));
    await page.getByLabel("NRD task", { exact: true }).selectOption("Training");
    await page.getByRole("button", { name: "Start Task" }).click();
    await expect(page.getByText("Task started")).toBeVisible();
    await expect(page.locator(".nrd-overview-card.active").getByText("Training", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Stop now" }).click();
    await expect(page.getByText("Task stopped")).toBeVisible();

    await page.getByLabel("NRD task", { exact: true }).selectOption("Team Meeting");
    await page.getByRole("button", { name: "Start Task" }).click();
    await expect(page.getByText("Task started")).toBeVisible();
    await page.getByRole("button", { name: "Stop with corrected end time…" }).click();
    await expect(page.getByRole("heading", { name: "Confirm NRD End Time" })).toBeVisible();
    await page.getByRole("button", { name: "Save Corrected End Time" }).click();
    await expect(page.getByText("NRD corrected and stopped")).toBeVisible();

    const historyLayout = await page
      .getByLabel("NRD history")
      .evaluate((history) => {
        const header = history.querySelector("thead th");
        return {
          overflowY: getComputedStyle(history).overflowY,
          maxHeight: getComputedStyle(history).maxHeight,
          headerPosition: header ? getComputedStyle(header).position : null,
        };
      });
    expect(historyLayout.overflowY).toBe("auto");
    expect(historyLayout.maxHeight).toBe("420px");
    expect(historyLayout.headerPosition).toBe("sticky");

    await expectDownload(
      page,
      page.getByRole("button", { name: "My Excel export" }),
      /\.xlsx$/
    );
    await signOut(page);

    await login(page, "admin");
    await page.goto("/nrd");
    await expectDownload(
      page,
      page.getByRole("button", { name: "All users (admin)" }),
      /\.xlsx$/
    );
    await signOut(page);
  });
});
