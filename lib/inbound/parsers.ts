// lib/inbound/parsers.ts

import * as XLSX from "xlsx";
import {
  DeviceMatch,
  ParsedLabel,
  ParseResult,
  RejectedRow,
  RejectedRowReason,
  Vendor,
  canonicalize,
  isImei,
  makeFail,
  makeOk,
  norm,
  resolveDeviceDisplay,
  uniq,
} from "./vendorParser";

/**
 * Helpers lecture XLSX
 */
function sheetToRows(bytes: Uint8Array): {
  rows: unknown[][];
  excelRow: (index: number) => number;
} {
  const wb = XLSX.read(bytes, { type: "array" });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true });
  // rows[0] is the first row of the sheet's used range, not always row 1.
  const firstRow = ws?.["!ref"] ? XLSX.utils.decode_range(ws["!ref"]).s.r : 0;
  return {
    // Blank cells come back as holes; fill them with undefined so that
    // findIndex/map callbacks always receive a value.
    rows: (rows || []).map((row) => Array.from(row)),
    excelRow: (index) => firstRow + index + 1,
  };
}

function cellText(value: unknown): string {
  return String(value ?? "").trim();
}

function isBlankRow(cells: unknown[]): boolean {
  return cells.every((cell) => cellText(cell) === "");
}

/**
 * Collects the rows a parser cannot import so the preview can list them
 * instead of showing fewer devices than the file without explanation.
 */
function createRejections() {
  const rejected: RejectedRow[] = [];
  const firstRowByImei = new Map<string, number>();

  const reject = (row: number, value: unknown, reason: RejectedRowReason) => {
    rejected.push({ row, value: cellText(value).slice(0, 40), reason });
  };

  return {
    rejected,
    reject,
    // Returns the IMEI, or records why the cell does not hold one.
    readImei(value: unknown, row: number): string | null {
      const imei = isImei(value);
      if (!imei) reject(row, value, cellText(value) ? "invalid_imei" : "missing_imei");
      return imei;
    },
    // Records an IMEI already seen in the file; returns true when repeated.
    isDuplicate(imei: string, row: number): boolean {
      const firstRow = firstRowByImei.get(imei);
      if (firstRow === undefined) {
        firstRowByImei.set(imei, row);
        return false;
      }
      rejected.push({ row, value: imei, reason: "duplicate_imei", first_row: firstRow });
      return true;
    },
  };
}

/**
 * Find best IMEI column by scanning rows:
 * returns column index that contains most "IMEI-like" values (14-17 digits).
 */
function detectImeiColumn(rows: unknown[][], maxScanRows = 60): number {
  const scanRows = rows.slice(0, Math.min(rows.length, maxScanRows));
  const maxCols = Math.max(...scanRows.map((r) => (r ? r.length : 0)), 0);

  const counts = new Array(maxCols).fill(0);

  const looksLikeImei = (v: unknown) => {
    const digits = String(v ?? "").replace(/\D/g, "");
    return /^\d{14,17}$/.test(digits);
  };

  for (const r of scanRows) {
    for (let c = 0; c < maxCols; c++) {
      if (looksLikeImei(r?.[c])) counts[c] += 1;
    }
  }

  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < counts.length; i++) {
    if (counts[i] > bestScore) {
      bestScore = counts[i];
      bestIdx = i;
    }
  }

  if (bestScore >= 3) return bestIdx;

  return -1;
}

/**
 * TELTONIKA parser for horizontally grouped blocks.
 */
export function parseTeltonikaExcel(bytes: Uint8Array, devices: DeviceMatch[]): ParseResult {
  const { rows, excelRow } = sheetToRows(bytes);
  if (!rows.length) return makeFail("Empty excel file", [], {});
  const rejections = createRejections();

  const debug: Record<string, unknown> = {};
  const unknown: string[] = [];

  const multOf = (deviceDisplay: string) =>
    devices.find((d) => d.display === deviceDisplay)?.units_per_imei ?? 1;

  // 1) header row detection
  let headerRowIdx = -1;
  for (let r = 0; r < Math.min(rows.length, 60); r++) {
    const cells = (rows[r] || []).map(norm);
    const hasImei = cells.some((c) => c.includes("imei"));
    const hasBox = cells.some((c) => c.includes("box"));
    if (hasImei && hasBox) {
      headerRowIdx = r;
      break;
    }
  }

  if (headerRowIdx < 0) {
    return makeFail("Could not detect header row (need BOX + IMEI headers)", [], {
      sampleTop: rows.slice(0, 10),
    });
  }

  const header = (rows[headerRowIdx] || []).map(norm);

  // 2) detect blocks
  const blocks: Array<{ start: number; boxCol1: number; boxCol2: number; imeiCol: number }> = [];
  for (let c = 0; c < header.length; c++) {
    const h = header[c] || "";
    const isBox = h === "box no." || (h.includes("box") && h.includes("no"));
    if (!isBox) continue;

    let imeiCol = -1;
    for (let k = c; k <= Math.min(header.length - 1, c + 14); k++) {
      if ((header[k] || "").includes("imei")) {
        imeiCol = k;
        break;
      }
    }
    if (imeiCol < 0) continue;

    const boxCol1 = c;
    const boxCol2 = Math.min(c + 1, header.length - 1);

    const already = blocks.some((b) => Math.abs(b.start - c) <= 2);
    if (already) continue;

    blocks.push({ start: c, boxCol1, boxCol2, imeiCol });
  }

  blocks.sort((a, b) => a.start - b.start);

  debug.headerRowIdx = headerRowIdx;
  debug.blocks = blocks;

  if (!blocks.length) {
    return makeFail("No blocks detected (expected repeated Box No + IMEI sections)", [], debug);
  }

  // 3) device name above block
  function deviceNameAbove(blockStartCol: number): string | null {
    for (let r = headerRowIdx - 1; r >= 0; r--) {
      const v = String((rows[r] || [])[blockStartCol] ?? "").trim();
      if (v) return v;
    }
    return null;
  }

  function hasLetters(v: unknown): boolean {
    return /[A-Z]/i.test(String(v ?? ""));
  }

  function extractRawDeviceFromCell(v: unknown): string | null {
    const s = String(v ?? "").trim();
    if (!s) return null;
    if (!hasLetters(s)) return null;

    const p = s.split("-")[0]?.trim();
    return p || null;
  }

  function extractBoxNoFromCell(v: unknown): string | null {
    const s = String(v ?? "").trim();
    if (!s) return null;

    const parts = s.split("-").map((x) => String(x).trim()).filter(Boolean);

    let boxNo: string | null = null;

    if (parts.length >= 3 && hasLetters(parts[0])) {
      boxNo = `${parts[1]}-${parts[2]}`;
    } else if (parts.length === 2 && !hasLetters(parts[0])) {
      boxNo = `${parts[0]}-${parts[1]}`;
    } else {
      boxNo = parts[0] || null;
    }

    const numericBox = boxNo?.match(/^(\d{1,3})-(\d{1,3})$/);
    if (numericBox) {
      return `${numericBox[1].padStart(3, "0")}-${numericBox[2].padStart(3, "0")}`;
    }

    return boxNo;
  }

  function pickDeviceCell(a: unknown, b: unknown): unknown {
    if (hasLetters(a)) return a;
    if (hasLetters(b)) return b;
    return null;
  }

  function pickBoxCell(a: unknown, b: unknown): unknown {
    const sa = String(a ?? "").trim();
    const sb = String(b ?? "").trim();

    if (sa.includes("-")) return a;
    if (sb.includes("-")) return b;

    if (sa) return a;
    if (sb) return b;

    return null;
  }

  function shouldUsePrimaryBoxColumn(block: {
    boxCol1: number;
    boxCol2: number;
    imeiCol: number;
  }) {
    const secondHeader = header[block.boxCol2] || "";
    const hasDedicatedSecondBoxColumn =
      secondHeader === "box no." ||
      (secondHeader.includes("box") && secondHeader.includes("no"));
    if (!hasDedicatedSecondBoxColumn) return true;

    // Recent Teltonika packing lists expose both the master carton and its
    // smaller inner boxes under the same "Box No." heading. The first column
    // is the master carton. Older exports can contain a stale master value,
    // so fall back to the inner-box column only when one inner box is linked
    // to conflicting master cartons.
    let currentPrimary: string | null = null;
    const primaryBoxesByInnerBox = new Map<string, Set<string>>();

    for (let r = headerRowIdx + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      if (!isImei(row[block.imeiCol])) continue;

      const primary = extractBoxNoFromCell(row[block.boxCol1]);
      if (primary) currentPrimary = primary;
      const inner = extractBoxNoFromCell(row[block.boxCol2]);
      if (!currentPrimary || !inner) continue;

      const parents = primaryBoxesByInnerBox.get(inner) || new Set<string>();
      parents.add(currentPrimary);
      primaryBoxesByInnerBox.set(inner, parents);
    }

    if (primaryBoxesByInnerBox.size === 0) return false;
    return !Array.from(primaryBoxesByInnerBox.values()).some(
      (parents) => parents.size > 1
    );
  }

  const byKey = new Map<
    string,
    { vendor: Vendor; device: string; box_no: string; imeis: string[] }
  >();
  const boxColumnSelections: Array<{
    blockStart: number;
    selected: number;
    source: "master" | "inner-fallback";
  }> = [];

  for (const [blockIndex, b] of blocks.entries()) {
    // A block ends where the next one starts; a shorter block leaves blank
    // cells below it while its neighbours continue.
    const blockEnd = blocks[blockIndex + 1]?.start ?? Number.POSITIVE_INFINITY;
    const rawAbove = deviceNameAbove(b.start) || "";
    let currentDeviceDisplay: string | null = null;

    const aboveResolved = rawAbove.trim() ? resolveDeviceDisplay(rawAbove.trim(), devices) : null;
    if (rawAbove.trim() && !aboveResolved) unknown.push(rawAbove.trim());
    currentDeviceDisplay = aboveResolved;

    let currentBoxNo: string | null = null;
    const usePrimaryBoxColumn = shouldUsePrimaryBoxColumn(b);
    boxColumnSelections.push({
      blockStart: b.start,
      selected: usePrimaryBoxColumn ? b.boxCol1 : b.boxCol2,
      source: usePrimaryBoxColumn ? "master" : "inner-fallback",
    });
    debug.boxColumnSelections = boxColumnSelections;

    for (let r = headerRowIdx + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      if (isBlankRow(row.slice(b.start, blockEnd))) continue;

      const boxCell1 = row[b.boxCol1];
      const boxCell2 = row[b.boxCol2];

      const devCell = pickDeviceCell(boxCell1, boxCell2);
      if (devCell !== null) {
        const rawFromCell = extractRawDeviceFromCell(devCell);
        if (rawFromCell) {
          const resolved = resolveDeviceDisplay(rawFromCell, devices);
          if (!resolved) unknown.push(rawFromCell);
          currentDeviceDisplay = resolved || currentDeviceDisplay;
        }
      }

      const bxCell = usePrimaryBoxColumn
        ? pickBoxCell(boxCell1, boxCell2)
        : pickBoxCell(boxCell2, boxCell1);
      if (bxCell !== null) {
        const boxNo = extractBoxNoFromCell(bxCell);
        if (boxNo) currentBoxNo = boxNo;
      }

      // A row holding only a device/box name (no S/N, IMEI, MAC…) only
      // switches the current device or box; it is not a missing IMEI.
      const deviceDataCells = row
        .slice(b.start, blockEnd)
        .filter((_, offset) => !(header[b.start + offset] || "").includes("box"));
      if (isBlankRow(deviceDataCells)) continue;

      const imei = rejections.readImei(row[b.imeiCol], excelRow(r));
      if (!imei) continue;

      if (!currentDeviceDisplay) {
        rejections.reject(excelRow(r), imei, "missing_device");
        continue;
      }
      if (!currentBoxNo) {
        rejections.reject(excelRow(r), imei, "missing_box");
        continue;
      }
      // Repeated IMEIs are still merged by uniq() below; only report them.
      rejections.isDuplicate(imei, excelRow(r));

      const key = `${currentDeviceDisplay}__${currentBoxNo}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          vendor: "teltonika",
          device: currentDeviceDisplay,
          box_no: currentBoxNo,
          imeis: [],
        });
      }
      byKey.get(key)!.imeis.push(imei);
    }
  }

  if (uniq(unknown).length > 0) {
    return makeFail(
      `device(s) not found in Admin > Devices: ${uniq(unknown).join(", ")}`,
      uniq(unknown),
      debug
    );
  }

  const labels: ParsedLabel[] = Array.from(byKey.values()).map((x) => {
    const imeis = uniq(x.imeis);
    const qty = imeis.length * multOf(x.device);
    return {
      vendor: x.vendor,
      device: x.device,
      box_no: x.box_no,
      imeis,
      qty,
      qr_data: "",
    };
  });

  return makeOk(labels, debug, [], rejections.rejected);
}

/**
 * QUICKLINK
 * Automatically matches CNHYCV200XEU2025... to CV200.
 */
export function parseQuicklinkExcel(bytes: Uint8Array, devices: DeviceMatch[]): ParseResult {
  const { rows, excelRow } = sheetToRows(bytes);
  if (!rows.length) return makeFail("Empty excel file", [], {});
  const rejections = createRejections();

  const multOf = (deviceDisplay: string) =>
    devices.find((d) => d.display === deviceDisplay)?.units_per_imei ?? 1;

  const header = (rows[0] || []).map(norm);
  const idxImei = header.findIndex((h) => h === "imei" || h.includes("imei"));
  const idxCarton = header.findIndex((h) => h === "carton" || h.includes("carton"));

  if (idxImei < 0) return makeFail("Quicklink: IMEI column not found", [], { header });
  if (idxCarton < 0) return makeFail("Quicklink: Carton column not found", [], { header });

  const debug: Record<string, unknown> = { header };
  const unknown: string[] = [];

  function extractBoxNo(carton: unknown): string | null {
    const s = String(carton ?? "").trim();
    if (!s) return null;
    const digits = s.replace(/\D/g, "");
    if (digits.length >= 5) return digits.slice(-5);
    return s.slice(-5) || null;
  }

  function guessDeviceRaw(carton: unknown): string | null {
    const s = String(carton ?? "").toUpperCase();
    if (!s) return null;

    if (s.includes("CV200")) return "CNHYCV200XEU";

    const m = s.match(/\b([A-Z]{2,}\d{2,}[A-Z0-9]{0,})\b/);
    return m ? m[1] : null;
  }

  const guesses: Record<string, number> = {};
  for (let r = 1; r < rows.length; r++) {
    const carton = (rows[r] || [])[idxCarton];
    const g = guessDeviceRaw(carton);
    if (g) guesses[g] = (guesses[g] || 0) + 1;
  }

  const deviceRawBest = Object.entries(guesses).sort((a, b) => b[1] - a[1])[0]?.[0] || null;

  if (!deviceRawBest) {
    return makeFail("Quicklink: could not guess device name from Carton", [], debug);
  }

  const deviceDisplay =
  resolveDeviceDisplay(deviceRawBest, devices);

  if (!deviceDisplay) {
    unknown.push(deviceRawBest);
    return makeFail(
      `device(s) not found in Admin > Devices: ${uniq(unknown).join(", ")}`,
      uniq(unknown),
      { ...debug, deviceRawBest }
    );
  }

  const byBox = new Map<string, string[]>();

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r] || [];
    if (isBlankRow(row)) continue;
    const imei = rejections.readImei(row[idxImei], excelRow(r));
    if (!imei) continue;

    const boxNo = extractBoxNo(row[idxCarton]);
    if (!boxNo) {
      rejections.reject(excelRow(r), imei, "missing_box");
      continue;
    }
    rejections.isDuplicate(imei, excelRow(r));

    const key = `${deviceDisplay}__${boxNo}`;
    if (!byBox.has(key)) byBox.set(key, []);
    byBox.get(key)!.push(imei);
  }

  const labels: ParsedLabel[] = Array.from(byBox.entries()).map(([key, imeis]) => {
    const box_no = key.split("__")[1] || "";
    const uniqImeis = uniq(imeis);
    const qty = uniqImeis.length * multOf(deviceDisplay);

    return {
      vendor: "quicklink",
      device: deviceDisplay,
      box_no,
      imeis: uniqImeis,
      qty,
      qr_data: "",
    };
  });

  return makeOk(
    labels,
    { ...debug, deviceRawBest, deviceDisplay },
    [],
    rejections.rejected
  );
}

/**
 * DIGITALMATTER
 */
export function parseDigitalMatterExcel(bytes: Uint8Array, devices: DeviceMatch[]): ParseResult {
  const { rows, excelRow } = sheetToRows(bytes);
  if (!rows.length) return makeFail("Empty excel file", [], {});
  const rejections = createRejections();

  const multOf = (deviceDisplay: string) =>
    devices.find((d) => d.display === deviceDisplay)?.units_per_imei ?? 1;

  const header = (rows[0] || []).map(norm);

  const idxImei = header.findIndex((h) => h.includes("imei"));
  const idxBox = header.findIndex(
    (h) => h.includes("box number") || h.includes("box")
  );

  if (idxImei < 0) {
    return makeFail("DigitalMatter: IMEI column not found", [], { header });
  }

  if (idxBox < 0) {
    return makeFail("DigitalMatter: Box Number column not found", [], { header });
  }

  const forcedDeviceRaw = "BarraGps";
  const deviceDisplay = resolveDeviceDisplay(forcedDeviceRaw, devices);

  if (!deviceDisplay) {
    return makeFail(
      `device(s) not found in Admin > Devices: ${forcedDeviceRaw}`,
      [forcedDeviceRaw],
      { header, forcedDeviceRaw }
    );
  }

  const byBox = new Map<string, string[]>();

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r] || [];
    if (isBlankRow(row)) continue;

    const imei = rejections.readImei(row[idxImei], excelRow(r));
    if (!imei) continue;

    const boxNo = String(row[idxBox] ?? "").trim();
    if (!boxNo) {
      rejections.reject(excelRow(r), imei, "missing_box");
      continue;
    }
    rejections.isDuplicate(imei, excelRow(r));

    const key = `${deviceDisplay}__${boxNo}`;

    if (!byBox.has(key)) byBox.set(key, []);
    byBox.get(key)!.push(imei);
  }

  const labels: ParsedLabel[] = Array.from(byBox.entries()).map(([key, imeis]) => {
    const box_no = key.split("__")[1] || "";
    const device = key.split("__")[0] || "";
    const uniqImeis = uniq(imeis);
    const qty = uniqImeis.length * multOf(device);

    return {
      vendor: "digitalmatter",
      device,
      box_no,
      imeis: uniqImeis,
      qty,
      qr_data: "",
    };
  });

  // With rejected rows the preview lists them instead of this generic error.
  if (labels.length === 0 && rejections.rejected.length === 0) {
    return makeFail("DigitalMatter: no valid IMEIs found", [], {
      header,
      sampleTop: rows.slice(0, 10),
    });
  }

  return makeOk(labels, { header, deviceDisplay }, [], rejections.rejected);
}

/**
 * TRUSTED / TRUSTER
 * Maps Truster models to StockPro device bins:
 * - T7LTE -> Neon-R
 * - T1 -> Neon-P
 * Groups rows into boxes using the Groupe column. Any text before the first
 * POD marker is ignored so exported logistics prefixes do not change the box ID.
 * Accepts "Serialnumber" as the IMEI column.
 * Automatically detects the IMEI column when its header changes.
 */
export function parseTrustedExcel(bytes: Uint8Array, devices: DeviceMatch[]): ParseResult {
  const { rows, excelRow } = sheetToRows(bytes);
  if (!rows.length) return makeFail("Empty excel file", [], {});
  const rejections = createRejections();

  const multOf = (deviceDisplay: string) =>
    devices.find((d) => d.display === deviceDisplay)?.units_per_imei ?? 1;

  const isImeiHeader = (value: string) =>
    value === "imei" ||
    value.includes("imei") ||
    value === "serialnumber" ||
    value === "serial number" ||
    value.includes("serialnumber") ||
    value.includes("serial number") ||
    value === "serial";
  const isModelHeader = (value: string) =>
    value === "model" ||
    value === "modele" ||
    value === "modèle" ||
    value.includes("model");
  const isGroupHeader = (value: string) =>
    value === "groupe" || value === "group" || value.includes("group");

  const scannedHeaders = rows
    .slice(0, Math.min(rows.length, 60))
    .map((row) => (row || []).map(norm));
  const headerRowIdx = scannedHeaders.findIndex(
    (candidate) =>
      candidate.some(isModelHeader) && candidate.some(isGroupHeader)
  );

  if (headerRowIdx < 0) {
    return makeFail(
      "Truster: header row not found (expected Model and Groupe columns)",
      [],
      { sampleTop: rows.slice(0, 10) }
    );
  }

  const header = scannedHeaders[headerRowIdx];
  const idxModel = header.findIndex(isModelHeader);
  const idxGroup = header.findIndex(isGroupHeader);

  const idxImeiHeader = header.findIndex(isImeiHeader);

  const idxImei =
    idxImeiHeader >= 0
      ? idxImeiHeader
      : detectImeiColumn(rows.slice(headerRowIdx), 60);

  if (idxImei < 0) {
    return makeFail(
      "Truster: IMEI/Serial column not found (expected IMEI or Serialnumber, or a column with many 15-digit values)",
      [],
      { headerRowIdx, header, sampleTop: rows.slice(0, 10) }
    );
  }

  const debug: Record<string, unknown> = {
    headerRowIdx,
    header,
    idxImei,
    idxModel,
    idxGroup,
  };
  const modelToBin: Record<string, string> = {
    T7LTE: "Neon-R",
    T1: "Neon-P",
  };
  const grouped = new Map<
    string,
    { device: string; box_no: string; imeis: string[] }
  >();
  const unsupportedModels = new Set<string>();
  const invalidGroups = new Set<string>();
  const missingBins = new Set<string>();

  for (let r = headerRowIdx + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    if (isBlankRow(row)) continue;
    const imei = rejections.readImei(row[idxImei], excelRow(r));
    if (!imei) continue;

    const rawModel = String(row[idxModel] ?? "").trim();
    const mappedBin = modelToBin[canonicalize(rawModel)];
    if (!mappedBin) {
      unsupportedModels.add(rawModel || "(empty)");
      continue;
    }

    const rawGroup = String(row[idxGroup] ?? "").trim();
    const podIndex = rawGroup.search(/POD/i);
    if (podIndex < 0) {
      invalidGroups.add(rawGroup || "(empty)");
      continue;
    }

    const deviceDisplay = resolveDeviceDisplay(mappedBin, devices);
    if (!deviceDisplay) {
      missingBins.add(mappedBin);
      continue;
    }

    if (rejections.isDuplicate(imei, excelRow(r))) continue;

    const boxNo = rawGroup.slice(podIndex).replace(/^pod/i, "POD").trim();
    const key = `${deviceDisplay}__${boxNo}`;
    const existing = grouped.get(key) || {
      device: deviceDisplay,
      box_no: boxNo,
      imeis: [],
    };
    existing.imeis.push(imei);
    grouped.set(key, existing);
  }

  if (unsupportedModels.size > 0) {
    return makeFail(
      `Truster: unsupported Model value(s): ${Array.from(unsupportedModels).join(", ")}. Supported mappings: T7LTE -> Neon-R, T1 -> Neon-P`,
      [],
      { ...debug, unsupportedModels: Array.from(unsupportedModels) }
    );
  }

  if (invalidGroups.size > 0) {
    return makeFail(
      `Truster: invalid Groupe value(s): ${Array.from(invalidGroups).join(", ")}. Every Groupe value must contain a box ID starting with POD`,
      [],
      { ...debug, invalidGroups: Array.from(invalidGroups) }
    );
  }

  if (missingBins.size > 0) {
    const names = Array.from(missingBins).sort();
    return makeFail(
      `Truster: bin(s) not found or inactive: ${names.join(", ")}. Create and activate the bin in Inventory Setup before importing`,
      names,
      { ...debug, missingBins: names }
    );
  }

  // With rejected rows the preview lists them instead of this generic error.
  if (grouped.size === 0 && rejections.rejected.length === 0) {
    return makeFail("Truster: no IMEI parsed from Serial/IMEI column", [], {
      ...debug,
    });
  }

  const labels: ParsedLabel[] = Array.from(grouped.values()).map((group) => ({
    vendor: "truster",
    device: group.device,
    box_no: group.box_no,
    imeis: group.imeis,
    qty: group.imeis.length * multOf(group.device),
    qr_data: "",
  }));

  return makeOk(
    labels,
    {
      ...debug,
      modelMappings: modelToBin,
      mode: "grouped_by_model_and_groupe",
    },
    [],
    rejections.rejected
  );
}

/**
 * Router principal
 */
export function parseVendorExcel(vendor: Vendor, bytes: Uint8Array, devices: DeviceMatch[]): ParseResult {
  switch (vendor) {
    case "teltonika":
      return parseTeltonikaExcel(bytes, devices);
    case "quicklink":
      return parseQuicklinkExcel(bytes, devices);
    case "digitalmatter":
      return parseDigitalMatterExcel(bytes, devices);
    case "truster":
      return parseTrustedExcel(bytes, devices);
    default:
      return makeFail("Unknown vendor", [], { vendor });
  }
}
