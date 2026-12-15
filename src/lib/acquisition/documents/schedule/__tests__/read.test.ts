import { describe, expect, it } from "vitest";
import {
  buildWorkbook,
  type CellInput,
} from "@/lib/acquisition/xlsx/__tests__/fixtures/xlsx-builder";
import { readSchedule } from "../read";
import { summarizeScheduleCells } from "../summary";

// Fixtures écrites ici, cas par cas : aucun échéancier réel. Prêt de 1 200 € à taux nul,
// 12 échéances de 100 €, sauf mention contraire.
const utf8 = (text: string) => new TextEncoder().encode(text);
const header = "date;ouverture;principal;interet;assurance;frais;cloture;total";
function csvRows(count: number, start = 0, opening = 1200): string[] {
  const rows: string[] = [];
  let balance = opening;
  for (let index = start; index < start + count; index += 1) {
    const month = String((index % 12) + 1).padStart(2, "0");
    const year = 2027 + Math.floor(index / 12);
    rows.push(`${year}-${month}-05;${balance};100;0;0;0;${balance - 100};100`);
    balance -= 100;
  }
  return rows;
}
const read = (
  text: string,
  options: Partial<{ principal: number | null; currency: string | null; name: string }> = {},
) =>
  readSchedule({
    bytes: utf8(text),
    fileName: options.name ?? "echeancier.csv",
    declaredCurrency: options.currency === undefined ? "EUR" : options.currency,
    contractPrincipal: options.principal === undefined ? 1200 : options.principal,
  });
const codes = (items: readonly { code: string }[]) => items.map((item) => item.code);

describe("échéancier CSV : lecture en candidats localisés", () => {
  it("lit le format explicite, cellule par cellule", () => {
    const reading = read([header, ...csvRows(12)].join("\n"));
    expect(reading.status).toBe("EXTRACTED");
    expect(reading.coverage.rowCount).toBe(12);
    expect(reading.coverage.completeness).toBe("COMPLETE");
    expect(reading.coverage.periodMonths).toBe(1);
    const cell = reading.fields.find((field) => field.boxCode === "L2.principal")!;
    expect(cell).toMatchObject({
      rowNumber: 2,
      cellRef: "C2",
      columnLabel: "principal",
      rawValue: "100",
      normalizedValue: 100,
      unit: "MONEY",
    });
    expect(reading.fields.find((field) => field.boxCode === "L2.dueDate")!.normalizedDate).toBe(
      "2027-01-05",
    );
    // Trois contrôles par ligne sauf la première (pas de chaînage) : 12 + 12 + 11.
    expect(reading.checks).toHaveLength(35);
    expect(reading.checks.find((check) => check.checkCode === "L3.CHAIN")).toMatchObject({
      left: ["L2.closingBalance"],
      right: ["L3.openingBalance"],
    });
    expect(reading.currency).toBe("EUR");
    expect(reading.currencySource).toBe("DECLARED");
  });

  it("reconnaît des en-têtes bancaires usuels après un préambule, et une ligne de total", () => {
    const text = [
      "Tableau d'amortissement;Prêt 123",
      "Devise : EUR",
      "",
      "Date d'échéance;Capital restant dû avant;Amortissement;Intérêts;Échéance;Capital restant dû",
      "05/01/2027;1 200,00;100,00;0,00;100,00;1 100,00",
      "05/02/2027;1 100,00;100,00;0,00;100,00;1 000,00",
      "05/03/2027;1 000,00;100,00;0,00;100,00;900,00",
      "Total;;300,00;0,00;300,00;",
    ].join("\n");
    const reading = read(text);
    expect(reading.status).toBe("EXTRACTED");
    expect(reading.layout?.headerRowNumber).toBe(4);
    expect(reading.layout?.columns.map((column) => column.key)).toEqual([
      "dueDate",
      "openingBalance",
      "principal",
      "interest",
      "total",
      "closingBalance",
    ]);
    expect(reading.layout?.footer).toHaveLength(1);
    expect(reading.currencySource).toBe("FILE");
    // Jour avant mois, tranché par la périodicité (tous les jours valent 05).
    expect(codes(reading.issues)).toContain("SCHEDULE_DATE_CONVENTION_FROM_PERIODICITY");
    expect(reading.fields.find((field) => field.boxCode === "L5.dueDate")?.normalizedDate).toBe(
      "2027-01-05",
    );
    expect(
      reading.fields.find((field) => field.boxCode === "L5.openingBalance")?.normalizedValue,
    ).toBe(1200);
    // Assurance et frais absents : inconnus ; le contrôle de total les désigne, il sera non
    // calculable en base (opérandes inexistants), jamais réussi.
    expect(reading.coverage.absentColumns).toEqual(["insurance", "fees"]);
    expect(reading.checks.find((check) => check.checkCode === "L5.TOTAL")?.right).toContain(
      "L5.insurance",
    );
    expect(reading.fields.some((field) => field.columnKey === "insurance")).toBe(false);
    // Commence au capital, finit à 900 € : extrait partiel, dit.
    expect(reading.coverage.completeness).toBe("PARTIAL");
    expect(codes(reading.issues)).toContain("SCHEDULE_PARTIAL_EXTRACT");
  });

  it("dit un extrait commencé en cours de prêt, et des échéances manquantes", () => {
    const rows = csvRows(6, 3, 900);
    rows.splice(2, 1);
    const reading = read([header, ...rows].join("\n"));
    expect(reading.coverage.completeness).toBe("PARTIAL");
    expect(reading.coverage.reasons.join(" ")).toContain("en cours de prêt");
    expect(codes(reading.issues)).toContain("SCHEDULE_ROW_MISSING");
  });

  it("ne juge pas la complétude sans capital du contrat", () => {
    const reading = read([header, ...csvRows(12)].join("\n"), { principal: null });
    expect(reading.coverage.completeness).toBe("UNKNOWN");
    expect(codes(reading.issues)).toContain("SCHEDULE_COMPLETENESS_UNKNOWN");
  });

  it("bloque une date dupliquée, un montant négatif ou illisible, et garde la cellule vide sans valeur", () => {
    const rows = csvRows(4);
    rows[1] = rows[0]!.replace(";100;0;0;0;", ";100;0;;0;");
    rows[2] = "2027-03-05;1000;-100;0;0;0;1100;-100";
    rows[3] = "2027-04-05;1100;abc;0;0;0;1000;100";
    const reading = read([header, ...rows].join("\n"));
    const blocked = reading.fields
      .filter((field) => field.validationStatus === "BLOCKED")
      .map((field) => field.boxCode);
    expect(blocked).toEqual(
      expect.arrayContaining(["L3.dueDate", "L4.principal", "L4.total", "L5.principal"]),
    );
    const empty = reading.fields.find((field) => field.boxCode === "L3.insurance")!;
    expect(empty.rawValue).toBeNull();
    expect(empty.normalizedValue).toBeNull();
    expect(empty.validationStatus).toBe("EXTRACTED");
  });

  it("conserve une colonne inconnue sans rôle, et annule deux colonnes rivales", () => {
    const text = [
      "date;principal;capital;commentaire",
      "2027-01-05;100;100;RAS",
      "2027-02-05;100;100;",
    ].join("\n");
    const reading = read(text);
    expect(reading.layout?.columns.map((column) => column.key)).toEqual([
      "dueDate",
      null,
      null,
      null,
    ]);
    expect(codes(reading.issues)).toEqual(
      expect.arrayContaining(["SCHEDULE_COLUMN_CONFLICT", "SCHEDULE_COLUMN_UNRECOGNISED"]),
    );
    expect(reading.fields.find((field) => field.boxCode === "L2.D")?.validationStatus).toBe(
      "UNKNOWN_BOX",
    );
  });

  it("refuse un fichier sans en-tête reconnu ou d'un format non pris en charge", () => {
    expect(read("a;b\n1;2").status).toBe("FAILED");
    expect(codes(read("a;b\n1;2").issues)).toContain("SCHEDULE_HEADER_NOT_FOUND");
    expect(read("x", { name: "echeancier.pdf" }).issues[0]?.code).toBe("FILE_REFUSED");
  });

  it("n'additionne pas deux devises, et nomme une devise absente", () => {
    const text = ["date;principal;devise", "2027-01-05;100;EUR", "2027-02-05;100;USD"].join("\n");
    expect(codes(read(text).issues)).toContain("SCHEDULE_CURRENCY_CONFLICT");
    expect(read(text).currency).toBeNull();
    const none = read(["date;principal", "2027-01-05;100", "2027-02-05;100"].join("\n"), {
      currency: null,
    });
    expect(none.currency).toBeNull();
    expect(none.issues.find((item) => item.code === "SCHEDULE_CURRENCY_NOT_STATED")?.severity).toBe(
      "WARNING",
    );
  });

  it("refuse plus de 1 200 échéances plutôt que de tronquer", () => {
    const rows = Array.from(
      { length: 1201 },
      (_, index) =>
        `${2027 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}-05;1`,
    );
    const reading = read(["date;principal", ...rows].join("\n"));
    expect(reading.status).toBe("FAILED");
    expect(codes(reading.issues)).toContain("SCHEDULE_ROW_LIMIT");
  });
});

describe("échéancier XLSX : lecteur existant, formules signalées, macros refusées", () => {
  const cols = ["A", "B", "C", "D", "E"];
  function workbook(extra: Partial<Parameters<typeof buildWorkbook>[0]> = {}, formula = false) {
    const rows: CellInput[][] = [
      ["Date", "Capital restant dû avant", "Capital amorti", "Intérêts", "Capital restant dû"].map(
        (value, index) => ({ ref: `${cols[index]}1`, type: "inlineStr" as const, value }),
      ),
    ];
    let balance = 1200;
    for (let index = 0; index < 12; index += 1) {
      const row = index + 2;
      rows.push([
        { ref: `A${row}`, value: String(46392 + index * 30), style: 1 },
        { ref: `B${row}`, value: String(balance) },
        { ref: `C${row}`, value: "100" },
        { ref: `D${row}`, value: "0" },
        formula && index === 0
          ? { ref: `E${row}`, value: String(balance - 100), formula: `B${row}-C${row}` }
          : { ref: `E${row}`, value: String(balance - 100) },
      ]);
      balance -= 100;
    }
    return buildWorkbook({ sheetName: "Echeancier", rows, dateStyleIndexes: [1], ...extra });
  }

  it("lit un classeur, localise feuille et cellule, signale une valeur de formule", () => {
    const reading = readSchedule({
      bytes: workbook({}, true),
      fileName: "pret.xlsx",
      declaredCurrency: "EUR",
      contractPrincipal: 1200,
    });
    expect(reading.sourceFormat).toBe("XLSX");
    expect(reading.status).toBe("EXTRACTED");
    expect(reading.layout?.sheetName).toBe("Echeancier");
    const cell = reading.fields.find((field) => field.boxCode === "L2.closingBalance")!;
    expect(cell).toMatchObject({
      sheetName: "Echeancier",
      cellRef: "E2",
      fromFormula: true,
      normalizedValue: 1100,
    });
    expect(codes(cell.issues)).toContain("CELL_FROM_FORMULA");
    expect(codes(reading.fields.find((field) => field.boxCode === "L2.dueDate")!.issues)).toContain(
      "CELL_DATE_SERIAL",
    );
    expect(reading.checks.some((check) => check.checkCode.endsWith(".TOTAL"))).toBe(false);
  });

  it("refuse un classeur porteur de macros, et un faux XLSX", () => {
    const macro = readSchedule({
      bytes: workbook({ withMacro: true }),
      fileName: "pret.xlsx",
      declaredCurrency: "EUR",
      contractPrincipal: null,
    });
    expect(macro.status).toBe("FAILED");
    expect(macro.issues[0]?.code).toBe("FILE_REFUSED");
    const fake = readSchedule({
      bytes: utf8(header),
      fileName: "pret.xlsx",
      declaredCurrency: "EUR",
      contractPrincipal: null,
    });
    expect(fake.status).toBe("FAILED");
  });
});

describe("synthèse de l'extrait", () => {
  it("additionne les seules cellules retenues, dit les manquantes, ne transforme pas l'absence en zéro", () => {
    const totals = summarizeScheduleCells([
      { rowNumber: 2, columnKey: "principal", status: "EXTRACTED", effectiveValue: 100.1 },
      { rowNumber: 3, columnKey: "principal", status: "CORRECTED", effectiveValue: 100.2 },
      { rowNumber: 4, columnKey: "principal", status: "REJECTED", effectiveValue: null },
      { rowNumber: 2, columnKey: "interest", status: "EXTRACTED", effectiveValue: null },
    ]);
    expect(totals.principal).toEqual({ total: 200.3, counted: 2, missing: 1 });
    expect(totals.interest).toEqual({ total: null, counted: 0, missing: 1 });
    expect(totals.insurance).toEqual({ total: null, counted: 0, missing: 0 });
  });
});
