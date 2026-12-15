/**
 * ÉCHÉANCIER TABULAIRE — LECTURE (B19)
 *
 * Fonction pure : des octets CSV ou XLSX entrent, des CANDIDATS sortent, chacun localisé
 * (feuille, ligne, colonne, cellule), avec sa valeur telle qu'imprimée, sa valeur comprise et
 * ses anomalies. Aucune finance n'est calculée ici : les contrôles sont DÉFINIS (quelles
 * cellules comparer) et CALCULÉS en base sur les cellules persistées.
 *
 * Distinctions tenues :
 *
 *   COLONNE ABSENTE ≠ COLONNE À ZÉRO   un échéancier sans colonne d'assurance ne dit pas que
 *                                      l'assurance est nulle ; il n'en dit rien.
 *   CELLULE VIDE ≠ CELLULE À ZÉRO      une cellule vide reste sans valeur.
 *   EXTRAIT ≠ ÉCHÉANCIER COMPLET       un tableau qui commence en milieu de prêt ou finit sur
 *                                      un solde positif est un extrait, et le dit.
 *   VALEUR EN CACHE ≠ VALEUR SAISIE    une cellule XLSX issue d'une formule est signalée ;
 *                                      aucune formule n'est évaluée.
 *   DEVISE LUE ≠ DEVISE DÉCLARÉE       la devise d'un fichier qui ne la porte pas est celle
 *                                      déclarée à l'import, nommée comme telle.
 */

import { CANDIDATE_DELIMITERS, detectDelimiter, parseDelimited } from "@/lib/acquisition/csv";
import {
  decodeSourceBytes,
  parseAmountWithConvention,
  parseDateWithConvention,
  resolveAmountConvention,
  resolveDateConvention,
} from "@/lib/acquisition/normalization";
import { readWorkbook } from "@/lib/acquisition/xlsx";
import { documentIssue, type DocumentIssue, type SourceFormat } from "../types";
import {
  candidateRoles,
  COLUMN_KIND,
  COLUMN_LABELS,
  columnLetter,
  foldHeader,
  type ScheduleColumnKey,
} from "./columns";

export const SCHEDULE_EXTRACTOR = "schedule-tabular";
export const SCHEDULE_EXTRACTOR_VERSION = "1";
export const SCHEDULE_SCHEMA_VERSION = "schedule/2026-09-25";

/** Plafonds : dépassés, le fichier est refusé, jamais tronqué. */
export const MAX_SCHEDULE_CSV_BYTES = 2 * 1024 * 1024;
export const MAX_SCHEDULE_ROWS = 1200;
/** Lignes examinées pour trouver l'en-tête (un préambule bancaire la précède souvent). */
const HEADER_SCAN_ROWS = 30;
/** Tolérance des contrôles : le centime, rien de plus. */
export const SCHEDULE_CHECK_TOLERANCE = 0.01;

type DateConvention = ReturnType<typeof resolveDateConvention>;
type AmountConvention = ReturnType<typeof resolveAmountConvention>;

export interface ScheduleReadInput {
  bytes: Uint8Array;
  fileName: string;
  /** Devise déclarée à l'import (proposée depuis la dette, visible et modifiable). */
  declaredCurrency: string | null;
  /** Capital initial du contrat, quand il est connu : sert à juger la complétude. */
  contractPrincipal: number | null;
}

export interface ScheduleColumn {
  index: number;
  letter: string;
  /** En-tête tel qu'imprimé. */
  label: string;
  /** Rôle reconnu, ou `null` : colonne conservée sans rôle. */
  key: ScheduleColumnKey | null;
}

export interface ScheduleLayout {
  sheetName: string | null;
  headerRowNumber: number;
  columns: ScheduleColumn[];
  /** Lignes avant l'en-tête, telles que lues (titre, référence du prêt, devise…). */
  preamble: Array<{ rowNumber: number; cells: string[] }>;
  /** Lignes de synthèse après les échéances (« Total »…), exclues des candidats. */
  footer: Array<{ rowNumber: number; cells: string[] }>;
}

export type TabularUnit = "MONEY" | "DATE" | "COUNT" | "TEXT";
export type TabularStatus = "EXTRACTED" | "BLOCKED" | "UNKNOWN_BOX";

export interface TabularField {
  /** Clé de cellule : `L{ligne}.{rôle}` ou `L{ligne}.{lettre}` pour une colonne sans rôle. */
  boxCode: string;
  sheetName: string | null;
  rowNumber: number;
  columnIndex: number;
  columnKey: ScheduleColumnKey | null;
  columnLabel: string;
  cellRef: string;
  rawValue: string | null;
  normalizedValue: number | null;
  normalizedDate: string | null;
  unit: TabularUnit;
  validationStatus: TabularStatus;
  fromFormula: boolean;
  issues: DocumentIssue[];
}

export interface ScheduleCheckDefinition {
  checkCode: string;
  label: string;
  severity: "BLOCKING" | "WARNING" | "INFO";
  tolerance: number;
  left: string[];
  right: string[];
  message: string;
}

export type ScheduleCompleteness = "COMPLETE" | "PARTIAL" | "UNKNOWN";

export interface ScheduleCoverage {
  rowCount: number;
  firstDueDate: string | null;
  lastDueDate: string | null;
  /** Pas en mois entre deux échéances, quand il est régulier. */
  periodMonths: number | null;
  completeness: ScheduleCompleteness;
  reasons: string[];
  absentColumns: ScheduleColumnKey[];
}

export interface ScheduleReading {
  family: "AMORTIZATION_SCHEDULE";
  sourceFormat: Extract<SourceFormat, "CSV" | "XLSX">;
  extractor: typeof SCHEDULE_EXTRACTOR;
  extractorVersion: typeof SCHEDULE_EXTRACTOR_VERSION;
  schemaVersion: typeof SCHEDULE_SCHEMA_VERSION;
  status: "EXTRACTED" | "FAILED";
  currency: string | null;
  currencySource: "FILE" | "DECLARED" | null;
  layout: ScheduleLayout | null;
  fields: TabularField[];
  checks: ScheduleCheckDefinition[];
  issues: DocumentIssue[];
  coverage: ScheduleCoverage;
}

interface GridRow {
  rowNumber: number;
  cells: string[];
}
interface Grid {
  sheetName: string | null;
  rows: GridRow[];
  formulaCells: Set<string>;
  serialCells: Set<string>;
}

const ISO_CURRENCY = /^[A-Z]{3}$/;
const DATE_SHAPE =
  /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.](\d{2}|\d{4}))([T\s].*)?$/;
const MONEY_SHAPE = /^[-+(]?[\d\s  .,]+[)\-]?\s*(€|eur|usd|chf|gbp|\$|£)?$/i;

function emptyCoverage(): ScheduleCoverage {
  return {
    rowCount: 0,
    firstDueDate: null,
    lastDueDate: null,
    periodMonths: null,
    completeness: "UNKNOWN",
    reasons: [],
    absentColumns: [],
  };
}

function failed(
  format: ScheduleReading["sourceFormat"],
  issues: DocumentIssue[],
  layout: ScheduleLayout | null = null,
): ScheduleReading {
  return {
    family: "AMORTIZATION_SCHEDULE",
    sourceFormat: format,
    extractor: SCHEDULE_EXTRACTOR,
    extractorVersion: SCHEDULE_EXTRACTOR_VERSION,
    schemaVersion: SCHEDULE_SCHEMA_VERSION,
    status: "FAILED",
    currency: null,
    currencySource: null,
    layout,
    fields: [],
    checks: [],
    issues,
    coverage: emptyCoverage(),
  };
}

/** Format DÉCLARÉ par l'extension, VÉRIFIÉ par le contenu (un XLSX est une archive ZIP). */
export function detectScheduleFormat(
  fileName: string,
  bytes: Uint8Array,
): ScheduleReading["sourceFormat"] | null {
  const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".xlsx")) return isZip ? "XLSX" : null;
  if (lower.endsWith(".csv") || lower.endsWith(".txt")) return isZip ? null : "CSV";
  return null;
}

/** Ligne d'en-tête : celle qui porte le plus de libellés reconnus, dont une date. */
function findHeader(grid: Grid): { index: number; recognised: number } | null {
  let best: { index: number; recognised: number } | null = null;
  for (let index = 0; index < Math.min(grid.rows.length, HEADER_SCAN_ROWS); index += 1) {
    const roles = grid.rows[index]!.cells.map((cell) => candidateRoles(cell));
    const recognised = roles.filter((role) => role.length > 0).length;
    const hasDate = roles.some((role) => role.includes("dueDate"));
    if (recognised >= 2 && hasDate && (best === null || recognised > best.recognised))
      best = { index, recognised };
  }
  return best;
}

function gridFromCsv(bytes: Uint8Array, issues: DocumentIssue[]): Grid | null {
  if (bytes.byteLength > MAX_SCHEDULE_CSV_BYTES) {
    issues.push(
      documentIssue(
        "FILE_REFUSED",
        "ERROR",
        null,
        null,
        null,
        `Fichier CSV supérieur à ${MAX_SCHEDULE_CSV_BYTES / (1024 * 1024)} Mo : refusé plutôt que lu en partie.`,
      ),
    );
    return null;
  }
  const decoded = decodeSourceBytes(bytes);
  if (decoded.encoding === "WINDOWS_1252")
    issues.push(
      documentIssue(
        "ENCODING_FALLBACK",
        "WARNING",
        null,
        null,
        null,
        "Le fichier n'est pas de l'UTF-8 valide : lu en Windows-1252. Vérifiez les accents des en-têtes.",
      ),
    );
  const parse = (delimiter: string): Grid => {
    const document = parseDelimited(decoded.text, delimiter, {
      maxRows: MAX_SCHEDULE_ROWS + HEADER_SCAN_ROWS + 20,
    });
    return {
      sheetName: null,
      rows: [{ rowNumber: 1, cells: document.headers }, ...document.rows],
      formulaCells: new Set(),
      serialCells: new Set(),
    };
  };
  const detected = detectDelimiter(decoded.text);
  if (!detected.issues.some((item) => item.severity === "ERROR")) return parse(detected.delimiter);
  // Un préambule (titre, référence du prêt) trouble la détection sur les premières lignes.
  // Le séparateur est alors celui qui fait apparaître un EN-TÊTE d'échéancier reconnu ; deux
  // séparateurs également convaincants ne sont pas départagés.
  const scored = CANDIDATE_DELIMITERS.map((delimiter) => {
    const grid = parse(delimiter);
    return { grid, score: findHeader(grid)?.recognised ?? 0 };
  })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 0 || (scored.length > 1 && scored[0]!.score === scored[1]!.score)) {
    issues.push(
      documentIssue(
        "FILE_REFUSED",
        "ERROR",
        null,
        null,
        null,
        "Séparateur de colonnes indécidable : le découpage des colonnes serait deviné.",
      ),
    );
    return null;
  }
  return scored[0]!.grid;
}

function gridsFromXlsx(bytes: Uint8Array, issues: DocumentIssue[]): Grid[] | null {
  const workbook = readWorkbook(bytes);
  if (!workbook.ok) {
    issues.push(
      documentIssue(
        "FILE_REFUSED",
        "ERROR",
        null,
        null,
        null,
        `Classeur refusé : ${workbook.message}`,
      ),
    );
    return null;
  }
  const serialBySheet = new Map<string, Set<string>>();
  for (const item of workbook.issues) {
    if (item.code === "DATE_SERIAL_DECODED" && item.sheet && item.cell) {
      const set = serialBySheet.get(item.sheet) ?? new Set<string>();
      set.add(item.cell);
      serialBySheet.set(item.sheet, set);
    }
  }
  return workbook.sheets.map((sheet) => ({
    sheetName: sheet.name,
    rows: sheet.rows.map((cells, index) => ({ rowNumber: index + 1, cells })),
    formulaCells: new Set(sheet.formulaCells),
    serialCells: serialBySheet.get(sheet.name) ?? new Set(),
  }));
}

function looksLike(kind: "DATE" | "MONEY", values: readonly string[]): boolean {
  const filled = values.map((value) => value.trim()).filter((value) => value.length > 0);
  if (filled.length === 0) return false;
  const pattern = kind === "DATE" ? DATE_SHAPE : MONEY_SHAPE;
  const matching = filled.filter((value) => pattern.test(value) && /\d/.test(value)).length;
  return matching / filled.length >= 0.8;
}

function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

function monthsBetween(from: string, to: string): number | null {
  for (let months = 1; months <= 24; months += 1) {
    if (addMonths(from, months) === to) return months;
    if (addMonths(from, months) > to) return null;
  }
  return null;
}

/** Une suite de dates strictement croissante à pas mensuel constant (fins de mois comprises). */
function regularStep(dates: readonly string[]): number | null {
  if (dates.length < 2) return null;
  let step: number | null = null;
  for (let index = 1; index < dates.length; index += 1) {
    const months = monthsBetween(dates[index - 1]!, dates[index]!);
    if (months === null) return null;
    if (step === null) step = months;
    else if (months !== step) return null;
  }
  return step;
}

/**
 * Convention jour/mois d'une colonne de dates. Si les valeurs ne la tranchent pas (toutes les
 * échéances tombent un jour ≤ 12), la PÉRIODICITÉ peut le faire : une seule des deux lectures
 * donne une suite régulière. Ce choix est DIT ; sans lui, les dates restent bloquées.
 */
function dateConventionOf(values: readonly string[], issues: DocumentIssue[]): DateConvention {
  const resolved = resolveDateConvention(values);
  if (resolved !== "AMBIGUOUS") return resolved;
  const filled = values.filter((value) => value.trim().length > 0);
  const read = (convention: DateConvention) =>
    filled.map((value) => parseDateWithConvention(value, convention).value);
  const dayFirst = read("DAY_FIRST");
  const monthFirst = read("MONTH_FIRST");
  const okDay =
    dayFirst.every((value) => value !== null) && regularStep(dayFirst as string[]) !== null;
  const okMonth =
    monthFirst.every((value) => value !== null) && regularStep(monthFirst as string[]) !== null;
  if (okDay !== okMonth) {
    issues.push(
      documentIssue(
        "SCHEDULE_DATE_CONVENTION_FROM_PERIODICITY",
        "INFO",
        null,
        null,
        null,
        okDay
          ? "Dates lues jour avant mois : c'est la seule lecture qui donne des échéances régulières. Vérifiez une date dans la pièce."
          : "Dates lues mois avant jour : c'est la seule lecture qui donne des échéances régulières. Vérifiez une date dans la pièce.",
      ),
    );
    return okDay ? "DAY_FIRST" : "MONTH_FIRST";
  }
  return "AMBIGUOUS";
}

function isFooterRow(cells: readonly string[]): boolean {
  const first = cells.find((cell) => cell.trim().length > 0);
  if (first === undefined) return false;
  return /^(total|totaux|sous total|cumul)\b/.test(foldHeader(first));
}

function readCurrencyFromPreamble(preamble: ScheduleLayout["preamble"]): string | null {
  for (const row of preamble) {
    const match = /devise\s*[:;=]?\s*([A-Za-z]{3})\b/i.exec(row.cells.join(" "));
    if (match) return match[1]!.toUpperCase();
  }
  return null;
}

export function readSchedule(input: ScheduleReadInput): ScheduleReading {
  const issues: DocumentIssue[] = [];
  const format = detectScheduleFormat(input.fileName, input.bytes);
  if (format === null) {
    return failed("CSV", [
      documentIssue(
        "FILE_REFUSED",
        "ERROR",
        null,
        null,
        input.fileName,
        "Format non pris en charge : un échéancier se dépose en CSV ou en XLSX. Les PDF restent à transcrire.",
      ),
    ]);
  }

  let grids: Grid[] | null;
  if (format === "CSV") {
    const grid = gridFromCsv(input.bytes, issues);
    grids = grid ? [grid] : null;
  } else grids = gridsFromXlsx(input.bytes, issues);
  if (grids === null) return failed(format, issues);

  const candidates = grids
    .map((grid) => ({ grid, header: findHeader(grid) }))
    .filter(
      (entry): entry is { grid: Grid; header: { index: number; recognised: number } } =>
        entry.header !== null,
    );
  if (candidates.length === 0) {
    return failed(format, [
      ...issues,
      documentIssue(
        "SCHEDULE_HEADER_NOT_FOUND",
        "ERROR",
        null,
        null,
        null,
        "Aucune ligne d'en-tête reconnue (il faut au moins une colonne de date et une autre colonne d'échéancier dans les 30 premières lignes).",
      ),
    ]);
  }
  if (candidates.length > 1)
    issues.push(
      documentIssue(
        "SCHEDULE_MULTIPLE_SHEETS",
        "WARNING",
        null,
        null,
        candidates.map((entry) => entry.grid.sheetName).join(", "),
        `Plusieurs feuilles ressemblent à un échéancier : seule « ${candidates[0]!.grid.sheetName} » est lue.`,
      ),
    );
  const { grid, header } = candidates[0]!;
  const headerRow = grid.rows[header.index]!;
  const preamble = grid.rows
    .slice(0, header.index)
    .filter((row) => row.cells.some((cell) => cell.trim().length > 0));

  // Lignes de données : tout ce qui suit l'en-tête, lignes vides ignorées, lignes de
  // synthèse (« Total ») mises de côté.
  const dataRows: GridRow[] = [];
  const footer: GridRow[] = [];
  for (const row of grid.rows.slice(header.index + 1)) {
    if (!row.cells.some((cell) => cell.trim().length > 0)) continue;
    if (isFooterRow(row.cells) || footer.length > 0) footer.push(row);
    else dataRows.push(row);
  }
  if (dataRows.length > MAX_SCHEDULE_ROWS) {
    return failed(format, [
      ...issues,
      documentIssue(
        "SCHEDULE_ROW_LIMIT",
        "ERROR",
        null,
        null,
        String(dataRows.length),
        `Plus de ${MAX_SCHEDULE_ROWS} échéances : refusé plutôt que tronqué.`,
      ),
    ]);
  }
  if (dataRows.length === 0) {
    return failed(format, [
      ...issues,
      documentIssue(
        "SCHEDULE_HEADER_NOT_FOUND",
        "ERROR",
        null,
        null,
        null,
        "En-tête reconnu, mais aucune ligne d'échéance ne le suit.",
      ),
    ]);
  }

  // Rôles des colonnes : le libellé propose, le contenu tranche, un doublon annule.
  const width = Math.max(headerRow.cells.length, ...dataRows.map((row) => row.cells.length));
  const columnValues = (index: number) => dataRows.map((row) => row.cells[index] ?? "");
  const proposed: Array<ScheduleColumnKey | null> = [];
  for (let index = 0; index < width; index += 1) {
    const roles = candidateRoles(headerRow.cells[index] ?? "");
    const values = columnValues(index);
    // Un libellé à rôle unique garde son rôle, sauf si le contenu est manifestement d'une
    // autre nature : une cellule illisible se bloque, elle ne retire pas son rôle à la colonne.
    // Un libellé à rôles multiples (« Échéance ») exige que le contenu tranche.
    const fits = (role: ScheduleColumnKey) => {
      const kind = COLUMN_KIND[role];
      if (roles.length === 1) {
        if (kind === "DATE") return !(looksLike("MONEY", values) && !looksLike("DATE", values));
        if (kind === "MONEY") return !looksLike("DATE", values);
        return true;
      }
      if (kind === "DATE") return looksLike("DATE", values);
      if (kind === "MONEY") return looksLike("MONEY", values);
      return false;
    };
    const fitting = roles.filter(fits);
    proposed.push(fitting.length === 1 ? fitting[0]! : null);
    if (roles.length > 0 && fitting.length !== 1)
      issues.push(
        documentIssue(
          "SCHEDULE_COLUMN_UNRECOGNISED",
          "WARNING",
          null,
          null,
          headerRow.cells[index] ?? "",
          `Colonne ${columnLetter(index)} « ${headerRow.cells[index] ?? ""} » : son contenu ne correspond pas au rôle que son en-tête suggère. Elle est conservée sans rôle.`,
        ),
      );
  }
  const counts = new Map<ScheduleColumnKey, number>();
  for (const key of proposed) if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  const columns: ScheduleColumn[] = proposed.map((key, index) => ({
    index,
    letter: columnLetter(index),
    label: headerRow.cells[index] ?? "",
    key: key !== null && (counts.get(key) ?? 0) > 1 ? null : key,
  }));
  for (const [key, count] of counts)
    if (count > 1)
      issues.push(
        documentIssue(
          "SCHEDULE_COLUMN_CONFLICT",
          "WARNING",
          null,
          null,
          COLUMN_LABELS[key],
          `${count} colonnes se disputent le rôle « ${COLUMN_LABELS[key]} » : aucune n'est retenue, toutes restent visibles.`,
        ),
      );
  for (const column of columns)
    if (
      column.key === null &&
      column.label.trim().length > 0 &&
      candidateRoles(column.label).length === 0
    )
      issues.push(
        documentIssue(
          "SCHEDULE_COLUMN_UNRECOGNISED",
          "INFO",
          null,
          null,
          column.label,
          `Colonne ${column.letter} « ${column.label} » non reconnue : conservée, elle n'entre dans aucun contrôle.`,
        ),
      );

  const layout: ScheduleLayout = {
    sheetName: grid.sheetName,
    headerRowNumber: headerRow.rowNumber,
    columns,
    preamble: preamble.map((row) => ({ rowNumber: row.rowNumber, cells: row.cells })),
    footer: footer.map((row) => ({ rowNumber: row.rowNumber, cells: row.cells })),
  };
  const byKey = new Map<ScheduleColumnKey, ScheduleColumn>();
  for (const column of columns) if (column.key) byKey.set(column.key, column);
  const dateColumn = byKey.get("dueDate");
  if (!dateColumn) {
    return failed(
      format,
      [
        ...issues,
        documentIssue(
          "SCHEDULE_DATE_COLUMN_MISSING",
          "ERROR",
          null,
          null,
          null,
          "Aucune colonne de date d'échéance exploitable : sans elle, aucune ligne n'est datée.",
        ),
      ],
      layout,
    );
  }

  // Conventions par colonne.
  const dateConvention = dateConventionOf(columnValues(dateColumn.index), issues);
  const amountConventions = new Map<number, AmountConvention>();
  for (const column of columns)
    if (column.key && COLUMN_KIND[column.key] === "MONEY")
      amountConventions.set(column.index, resolveAmountConvention(columnValues(column.index)));

  // Candidats : chaque cellule de chaque ligne d'échéance, colonnes sans rôle comprises.
  const fields: TabularField[] = [];
  const fileCurrencies = new Set<string>();
  const dueDates: Array<{ rowNumber: number; date: string; field: TabularField }> = [];
  for (const row of dataRows) {
    for (const column of columns) {
      const raw = (row.cells[column.index] ?? "").trim();
      const cellRef = `${column.letter}${row.rowNumber}`;
      const fieldIssues: DocumentIssue[] = [];
      const fromFormula = grid.formulaCells.has(cellRef);
      const boxCode = `L${row.rowNumber}.${column.key ?? column.letter}`;
      if (fromFormula)
        fieldIssues.push(
          documentIssue(
            "CELL_FROM_FORMULA",
            "INFO",
            null,
            boxCode,
            raw,
            "Valeur calculée par une formule du classeur, lue telle que mise en cache : elle peut être périmée si le classeur n'a pas été recalculé.",
          ),
        );
      if (grid.serialCells.has(cellRef))
        fieldIssues.push(
          documentIssue(
            "CELL_DATE_SERIAL",
            "INFO",
            null,
            boxCode,
            raw,
            "Date stockée en numéro de série par le tableur, décodée selon l'époque du classeur.",
          ),
        );
      const base = {
        boxCode,
        sheetName: grid.sheetName,
        rowNumber: row.rowNumber,
        columnIndex: column.index,
        columnKey: column.key,
        columnLabel: column.label,
        cellRef,
        rawValue: raw.length > 0 ? raw : null,
        fromFormula,
      };
      if (column.key === null) {
        fields.push({
          ...base,
          normalizedValue: null,
          normalizedDate: null,
          unit: "TEXT",
          validationStatus: "UNKNOWN_BOX",
          issues: fieldIssues,
        });
        continue;
      }
      const kind = COLUMN_KIND[column.key];
      if (kind === "DATE") {
        const parsed = parseDateWithConvention(raw, dateConvention);
        const blocked = parsed.code !== "OK";
        if (blocked)
          fieldIssues.push(
            documentIssue(
              parsed.code === "EMPTY"
                ? "BOX_WITHOUT_VALUE"
                : parsed.code === "AMBIGUOUS"
                  ? "BOX_VALUE_AMBIGUOUS_CONVENTION"
                  : "BOX_VALUE_UNREADABLE",
              "ERROR",
              null,
              boxCode,
              raw,
              parsed.code === "EMPTY"
                ? "Échéance sans date : la ligne n'est pas datable."
                : parsed.code === "AMBIGUOUS"
                  ? "Date lisible de deux façons (jour/mois) : corrigez-la ou écartez la ligne."
                  : "Date illisible ou inexistante au calendrier.",
            ),
          );
        const field: TabularField = {
          ...base,
          normalizedValue: null,
          normalizedDate: parsed.value,
          unit: "DATE",
          validationStatus: blocked ? "BLOCKED" : "EXTRACTED",
          issues: fieldIssues,
        };
        fields.push(field);
        if (parsed.value) dueDates.push({ rowNumber: row.rowNumber, date: parsed.value, field });
        continue;
      }
      if (kind === "TEXT") {
        const code = raw.toUpperCase();
        if (ISO_CURRENCY.test(code)) fileCurrencies.add(code);
        fields.push({
          ...base,
          normalizedValue: null,
          normalizedDate: null,
          unit: "TEXT",
          validationStatus: raw.length === 0 || ISO_CURRENCY.test(code) ? "EXTRACTED" : "BLOCKED",
          issues: fieldIssues,
        });
        continue;
      }
      if (kind === "COUNT") {
        const value = /^\d{1,5}$/.test(raw) ? Number(raw) : null;
        fields.push({
          ...base,
          normalizedValue: value,
          normalizedDate: null,
          unit: "COUNT",
          validationStatus: raw.length > 0 && value === null ? "BLOCKED" : "EXTRACTED",
          issues: fieldIssues,
        });
        continue;
      }
      const parsed = parseAmountWithConvention(
        raw,
        amountConventions.get(column.index) ?? "AMBIGUOUS",
      );
      let status: TabularStatus = "EXTRACTED";
      if (parsed.code === "UNPARSEABLE" || parsed.code === "AMBIGUOUS") {
        status = "BLOCKED";
        fieldIssues.push(
          documentIssue(
            parsed.code === "AMBIGUOUS" ? "BOX_VALUE_AMBIGUOUS_CONVENTION" : "BOX_VALUE_UNREADABLE",
            "ERROR",
            null,
            boxCode,
            raw,
            parsed.code === "AMBIGUOUS"
              ? "Séparateur décimal indécidable dans cette colonne : 1,234 peut valoir 1,234 ou 1 234. Corrigez la valeur."
              : "Montant illisible.",
          ),
        );
      } else if (parsed.value !== null && parsed.value < 0) {
        status = "BLOCKED";
        fieldIssues.push(
          documentIssue(
            "SCHEDULE_NEGATIVE_AMOUNT",
            "ERROR",
            null,
            boxCode,
            raw,
            "Montant négatif dans un échéancier : un remboursement ou une régularisation ne se lit pas comme une échéance. Corrigez ou écartez.",
          ),
        );
      }
      fields.push({
        ...base,
        normalizedValue: status === "BLOCKED" ? null : parsed.value,
        normalizedDate: null,
        unit: "MONEY",
        validationStatus: status,
        issues: fieldIssues,
      });
    }
  }

  // Ordre, doublons et régularité des dates.
  const seen = new Map<string, number>();
  for (let index = 0; index < dueDates.length; index += 1) {
    const current = dueDates[index]!;
    const earlier = seen.get(current.date);
    if (earlier !== undefined) {
      current.field.validationStatus = "BLOCKED";
      current.field.issues.push(
        documentIssue(
          "SCHEDULE_DUPLICATE_DUE_DATE",
          "ERROR",
          null,
          current.field.boxCode,
          current.date,
          `Même date d'échéance qu'à la ligne ${earlier} : deux prélèvements ou une ligne dupliquée. Écartez l'une des deux, ou corrigez la date.`,
        ),
      );
    } else seen.set(current.date, current.rowNumber);
    const previous = dueDates[index - 1];
    if (previous && current.date < previous.date)
      current.field.issues.push(
        documentIssue(
          "SCHEDULE_DATE_ORDER",
          "WARNING",
          null,
          current.field.boxCode,
          current.date,
          `Date antérieure à celle de la ligne ${previous.rowNumber} : l'ordre des échéances est à vérifier.`,
        ),
      );
  }
  const sortedDates = [...new Set(dueDates.map((entry) => entry.date))].sort();
  const steps: number[] = [];
  for (let index = 1; index < sortedDates.length; index += 1) {
    const months = monthsBetween(sortedDates[index - 1]!, sortedDates[index]!);
    if (months !== null) steps.push(months);
  }
  // Pas le plus fréquent ; à égalité, le plus court (un trou ne fait jamais le pas).
  const frequency = new Map<number, number>();
  for (const step of steps) frequency.set(step, (frequency.get(step) ?? 0) + 1);
  const modal = [...frequency.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? null;
  let missingRows = 0;
  if (modal !== null)
    for (const step of steps)
      if (step > modal && step % modal === 0) missingRows += step / modal - 1;
  const irregular =
    steps.some((step) => modal !== null && step % modal !== 0) ||
    steps.length < sortedDates.length - 1;
  if (missingRows > 0)
    issues.push(
      documentIssue(
        "SCHEDULE_ROW_MISSING",
        "WARNING",
        null,
        null,
        String(missingRows),
        `${missingRows} échéance(s) manquante(s) dans la suite des dates : l'extrait est incomplet, rien n'est reconstitué.`,
      ),
    );
  if (irregular)
    issues.push(
      documentIssue(
        "SCHEDULE_PERIODICITY_IRREGULAR",
        "INFO",
        null,
        null,
        null,
        "Écarts entre échéances irréguliers : vérifiez les dates (report, échéance décalée, ligne ajoutée).",
      ),
    );

  // Devise : lue dans le fichier, sinon déclarée à l'import, jamais supposée.
  const preambleCurrency = readCurrencyFromPreamble(layout.preamble);
  if (preambleCurrency) fileCurrencies.add(preambleCurrency);
  let currency: string | null = null;
  let currencySource: ScheduleReading["currencySource"] = null;
  const declared = input.declaredCurrency?.toUpperCase() ?? null;
  if (fileCurrencies.size > 1) {
    issues.push(
      documentIssue(
        "SCHEDULE_CURRENCY_CONFLICT",
        "ERROR",
        null,
        null,
        [...fileCurrencies].join(", "),
        "Plusieurs devises dans le même échéancier : ses montants ne s'additionnent pas.",
      ),
    );
  } else if (fileCurrencies.size === 1) {
    currency = [...fileCurrencies][0]!;
    currencySource = "FILE";
    if (declared && declared !== currency)
      issues.push(
        documentIssue(
          "SCHEDULE_CURRENCY_CONFLICT",
          "WARNING",
          null,
          null,
          `${currency} / ${declared}`,
          `Le fichier indique ${currency}, la devise déclarée à l'import est ${declared} : c'est celle du fichier qui est lue.`,
        ),
      );
  } else if (declared && ISO_CURRENCY.test(declared)) {
    currency = declared;
    currencySource = "DECLARED";
    issues.push(
      documentIssue(
        "SCHEDULE_CURRENCY_NOT_STATED",
        "INFO",
        null,
        null,
        currency,
        `Le fichier ne porte pas de devise : ${currency}, déclarée à l'import, est retenue.`,
      ),
    );
  } else {
    issues.push(
      documentIssue(
        "SCHEDULE_CURRENCY_NOT_STATED",
        "WARNING",
        null,
        null,
        null,
        "Ni le fichier ni l'import ne déclarent de devise : les montants se lisent, ils ne s'additionnent pas.",
      ),
    );
  }

  // Contrôles : DÉFINIS ici, CALCULÉS en base. Une colonne absente rend le contrôle non
  // calculable (son opérande n'existe pas), jamais réussi.
  const has = (key: ScheduleColumnKey) => byKey.has(key);
  const checks: ScheduleCheckDefinition[] = [];
  const rowNumbers = dataRows.map((row) => row.rowNumber);
  const code = (rowNumber: number, key: ScheduleColumnKey) => `L${rowNumber}.${key}`;
  for (let index = 0; index < rowNumbers.length; index += 1) {
    const rowNumber = rowNumbers[index]!;
    if (has("openingBalance") && has("principal") && has("closingBalance"))
      checks.push({
        checkCode: `L${rowNumber}.CONTINUITY`,
        label: `Ligne ${rowNumber} : ouverture = capital amorti + clôture`,
        severity: "WARNING",
        tolerance: SCHEDULE_CHECK_TOLERANCE,
        left: [code(rowNumber, "openingBalance")],
        right: [code(rowNumber, "principal"), code(rowNumber, "closingBalance")],
        message:
          "Un écart peut venir d'un déblocage, d'intérêts capitalisés ou d'un arrondi : il est montré, jamais corrigé.",
      });
    if (has("total") && has("principal"))
      checks.push({
        checkCode: `L${rowNumber}.TOTAL`,
        label: `Ligne ${rowNumber} : total = capital + intérêts + assurance + frais`,
        severity: "WARNING",
        tolerance: SCHEDULE_CHECK_TOLERANCE,
        left: [code(rowNumber, "total")],
        right: (["principal", "interest", "insurance", "fees"] as const).map((key) =>
          code(rowNumber, key),
        ),
        message:
          "Une colonne absente rend ce contrôle non calculable : une assurance non imprimée n'est pas une assurance nulle.",
      });
    const previous = rowNumbers[index - 1];
    if (previous !== undefined && has("openingBalance") && has("closingBalance"))
      checks.push({
        checkCode: `L${rowNumber}.CHAIN`,
        label: `Ligne ${rowNumber} : ouverture = clôture de la ligne ${previous}`,
        severity: "WARNING",
        tolerance: SCHEDULE_CHECK_TOLERANCE,
        left: [code(previous, "closingBalance")],
        right: [code(rowNumber, "openingBalance")],
        message:
          "Une rupture de continuité signale une ligne manquante, un remboursement anticipé ou un déblocage.",
      });
  }

  // Couverture et complétude : un extrait se dit extrait.
  const absentColumns = (
    [
      "openingBalance",
      "principal",
      "interest",
      "insurance",
      "fees",
      "total",
      "closingBalance",
    ] as const
  ).filter((key) => !has(key));
  if (absentColumns.length > 0)
    issues.push(
      documentIssue(
        "SCHEDULE_COLUMN_ABSENT",
        "INFO",
        null,
        null,
        absentColumns.map((key) => COLUMN_LABELS[key]).join(", "),
        `Colonnes absentes du fichier : ${absentColumns
          .map((key) => COLUMN_LABELS[key].toLowerCase())
          .join(", ")}. Elles restent inconnues, jamais nulles.`,
      ),
    );
  const valueAt = (rowNumber: number | undefined, key: ScheduleColumnKey) =>
    rowNumber === undefined
      ? null
      : (fields.find((field) => field.rowNumber === rowNumber && field.columnKey === key)
          ?.normalizedValue ?? null);
  const reasons: string[] = [];
  let completeness: ScheduleCompleteness = "UNKNOWN";
  const firstOpening = valueAt(rowNumbers[0], "openingBalance");
  const lastClosing = valueAt(rowNumbers.at(-1), "closingBalance");
  if (missingRows > 0)
    reasons.push(`${missingRows} échéance(s) manquante(s) dans la suite des dates`);
  if (lastClosing !== null && lastClosing > SCHEDULE_CHECK_TOLERANCE)
    reasons.push(
      "le dernier capital restant dû n'est pas nul : l'échéancier ne va pas jusqu'au terme",
    );
  if (
    firstOpening !== null &&
    input.contractPrincipal !== null &&
    Math.abs(firstOpening - input.contractPrincipal) > SCHEDULE_CHECK_TOLERANCE
  )
    reasons.push(
      "le premier capital restant dû diffère du capital emprunté : l'extrait commence en cours de prêt",
    );
  if (reasons.length > 0) completeness = "PARTIAL";
  else if (firstOpening !== null && lastClosing !== null && input.contractPrincipal !== null)
    completeness = "COMPLETE";
  if (completeness === "PARTIAL")
    issues.push(
      documentIssue(
        "SCHEDULE_PARTIAL_EXTRACT",
        "WARNING",
        null,
        null,
        null,
        `Extrait partiel : ${reasons.join(" ; ")}. Aucun coût total du prêt n'en est tiré.`,
      ),
    );
  else if (completeness === "UNKNOWN") {
    const missing = [
      firstOpening === null ? "premier capital restant dû" : null,
      lastClosing === null ? "dernier capital restant dû" : null,
      input.contractPrincipal === null ? "capital emprunté du contrat" : null,
    ].filter(Boolean);
    reasons.push(`complétude non vérifiable : ${missing.join(", ")} inconnu(s)`);
    issues.push(
      documentIssue(
        "SCHEDULE_COMPLETENESS_UNKNOWN",
        "INFO",
        null,
        null,
        null,
        `Complétude non vérifiable (${missing.join(", ")}) : l'échéancier n'est présenté ni complet ni partiel.`,
      ),
    );
  }

  return {
    family: "AMORTIZATION_SCHEDULE",
    sourceFormat: format,
    extractor: SCHEDULE_EXTRACTOR,
    extractorVersion: SCHEDULE_EXTRACTOR_VERSION,
    schemaVersion: SCHEDULE_SCHEMA_VERSION,
    status: "EXTRACTED",
    currency,
    currencySource,
    layout,
    fields,
    checks,
    issues,
    coverage: {
      rowCount: rowNumbers.length,
      firstDueDate: sortedDates[0] ?? null,
      lastDueDate: sortedDates.at(-1) ?? null,
      periodMonths: irregular ? null : modal,
      completeness,
      reasons,
      absentColumns,
    },
  };
}
