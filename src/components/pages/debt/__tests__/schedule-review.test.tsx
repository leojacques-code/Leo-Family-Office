import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ScheduleReview } from "../schedule-review";
import type {
  ScheduleCellView,
  ScheduleReviewPreview,
} from "@/lib/data/schedule-document-contracts";

function cell(
  partial: Partial<ScheduleCellView> &
    Pick<ScheduleCellView, "fieldId" | "boxCode" | "rowNumber" | "cellRef">,
): ScheduleCellView {
  return {
    sheetName: null,
    columnKey: "principal",
    columnLabel: "principal",
    unit: "MONEY",
    rawValue: "100",
    normalizedValue: 100,
    normalizedDate: null,
    userValue: null,
    userDate: null,
    effectiveValue: 100,
    effectiveDate: null,
    userReason: null,
    validationStatus: "EXTRACTED",
    fromFormula: false,
    decisionRevision: 0,
    issues: [],
    ...partial,
  };
}

const preview: ScheduleReviewPreview = {
  runId: "run-1",
  liabilityId: "loan-1",
  liabilityName: "Prêt test",
  status: "EXTRACTED",
  sourceFormat: "CSV",
  fileName: "echeancier.csv",
  fileSizeBytes: 200,
  extractedAt: "2026-12-15T10:00:00Z",
  validatedAt: null,
  reading: {
    extractor: "schedule-tabular",
    extractorVersion: "1",
    schemaVersion: "schedule/2026-09-25",
  },
  currency: "EUR",
  currencySource: "DECLARED",
  layout: {
    sheetName: null,
    headerRowNumber: 1,
    columns: [
      { index: 0, letter: "A", label: "date", key: "dueDate" },
      { index: 1, letter: "B", label: "principal", key: "principal" },
    ],
    preamble: [],
    footer: [],
  },
  coverage: {
    rowCount: 2,
    firstDueDate: "2027-01-05",
    lastDueDate: "2027-02-05",
    periodMonths: 1,
    completeness: "PARTIAL",
    reasons: ["le dernier capital restant dû n'est pas nul"],
    absentColumns: ["insurance"],
  },
  counts: { cells: 4, blocked: 1, corrected: 0, failedChecks: 0, notComputableChecks: 2 },
  cells: [
    cell({
      fieldId: "d2",
      boxCode: "L2.dueDate",
      rowNumber: 2,
      cellRef: "A2",
      columnKey: "dueDate",
      columnLabel: "date",
      unit: "DATE",
      rawValue: "2027-01-05",
      normalizedValue: null,
      effectiveValue: null,
      normalizedDate: "2027-01-05",
      effectiveDate: "2027-01-05",
    }),
    cell({ fieldId: "p2", boxCode: "L2.principal", rowNumber: 2, cellRef: "B2" }),
    cell({
      fieldId: "d3",
      boxCode: "L3.dueDate",
      rowNumber: 3,
      cellRef: "A3",
      columnKey: "dueDate",
      columnLabel: "date",
      unit: "DATE",
      rawValue: "2027-02-05",
      normalizedValue: null,
      effectiveValue: null,
      normalizedDate: "2027-02-05",
      effectiveDate: "2027-02-05",
    }),
    cell({
      fieldId: "p3",
      boxCode: "L3.principal",
      rowNumber: 3,
      cellRef: "B3",
      rawValue: "1OO",
      normalizedValue: null,
      effectiveValue: null,
      validationStatus: "BLOCKED",
      issues: [
        {
          code: "BOX_VALUE_UNREADABLE",
          severity: "ERROR",
          page: null,
          boxCode: "L3.principal",
          sourceValue: "1OO",
          message: "Montant illisible.",
        },
      ],
    }),
  ],
  checks: [],
  issues: [],
  decisions: {},
  totals: {
    principal: { total: 100, counted: 1, missing: 1 },
    interest: { total: null, counted: 0, missing: 0 },
    insurance: { total: null, counted: 0, missing: 0 },
    fees: { total: null, counted: 0, missing: 0 },
    total: { total: null, counted: 0, missing: 0 },
  },
  existingSchedule: null,
  documentId: "doc-1",
  supersedesRunId: null,
  stagingCleanupFailed: false,
};

function mockFetch(responses: Array<{ status?: number; body: unknown }>) {
  const fetchMock = vi.fn();
  for (const response of responses)
    fetchMock.mockResolvedValueOnce({
      ok: (response.status ?? 200) < 400,
      status: response.status ?? 200,
      json: async () => response.body,
    });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("revue d'un échéancier lu (B19)", () => {
  it("ouvre sur la cellule à corriger, partagée entre la pièce et les valeurs lues", async () => {
    mockFetch([{ body: preview }]);
    render(<ScheduleReview runId="run-1" onClose={vi.fn()} />);
    const panel = await screen.findByRole("article", { name: "Cellule B3" });
    expect(within(panel).getByText("1OO")).toBeInTheDocument();
    expect(within(panel).getByText("À corriger")).toBeInTheDocument();
    // Sélectionner une cellule dans la pièce sélectionne la même dans les valeurs lues.
    fireEvent.click(screen.getByRole("button", { name: "Cellule B2 : 100" }));
    expect(await screen.findByRole("article", { name: "Cellule B2" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Capital amorti, ligne 2/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("exige un motif avant de corriger, et transmet la révision lue avec un montant en texte", async () => {
    const fetchMock = mockFetch([{ body: preview }, { body: preview }]);
    render(<ScheduleReview runId="run-1" onClose={vi.fn()} />);
    const panel = await screen.findByRole("article", { name: "Cellule B3" });
    fireEvent.change(within(panel).getByLabelText(/Montant retenu/), {
      target: { value: "1 000,50" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Corriger" }));
    expect(within(panel).getByRole("alert")).toHaveTextContent("motif");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.change(within(panel).getByLabelText("Motif"), { target: { value: "Lettre O" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Corriger" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({
      action: "decide",
      fieldId: "p3",
      decision: "correct",
      expectedRevision: 0,
      reason: "Lettre O",
      value: "1000.5",
    });
  });

  it("ne laisse pas valider tant qu'une cellule est bloquée, et dit que rien n'est appliqué au prêt", async () => {
    mockFetch([{ body: preview }]);
    render(<ScheduleReview runId="run-1" onClose={vi.fn()} />);
    const synthesis = await screen.findByRole("region", { name: "Synthèse avant validation" });
    expect(within(synthesis).getByRole("button", { name: "Valider cette lecture" })).toBeDisabled();
    expect(synthesis).toHaveTextContent("1 cellule(s) à corriger");
    expect(synthesis).toHaveTextContent("Rien n’est appliqué au prêt");
    expect(synthesis).toHaveTextContent("Totaux de l’extrait");
    expect(within(synthesis).getAllByText("Colonne absente", { selector: "dd" })).toHaveLength(4);
  });

  it("relit la lecture après un conflit de révision, sans perdre le message", async () => {
    const fetchMock = mockFetch([
      { body: preview },
      { status: 409, body: { error: "Cette cellule a été décidée ailleurs." } },
      { body: preview },
    ]);
    render(<ScheduleReview runId="run-1" onClose={vi.fn()} />);
    const panel = await screen.findByRole("article", { name: "Cellule B3" });
    fireEvent.change(within(panel).getByLabelText("Motif"), { target: { value: "Illisible" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Écarter" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(screen.getAllByRole("alert")[0]).toHaveTextContent("décidée ailleurs");
  });

  it("ouvre l'aide « ? » au clavier et la ferme par Échap", async () => {
    mockFetch([{ body: preview }]);
    const user = userEvent.setup();
    render(<ScheduleReview runId="run-1" onClose={vi.fn()} />);
    const trigger = await screen.findByRole("button", { name: "Aide : Extrait partiel" });
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("note")).toHaveTextContent("Aucun coût total du prêt");
    await user.keyboard("{Escape}");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });
});
