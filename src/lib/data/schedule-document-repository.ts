import { requireActor } from "@/lib/auth";
import "server-only";

import { createHash } from "node:crypto";

import type { PostgrestError } from "@supabase/supabase-js";

import {
  readSchedule,
  summarizeScheduleCells,
  type ScheduleColumnKey,
  type ScheduleCoverage,
  type ScheduleLayout,
  type TabularField,
} from "@/lib/acquisition/documents/schedule";
import type {
  DocumentIssue,
  ExtractionFieldStatus,
  ExtractionRunStatus,
} from "@/lib/acquisition/documents/types";
import { MAX_XLSX_BYTES } from "@/lib/acquisition/xlsx";
import type { DocumentCheckView } from "@/lib/data/document-contracts";
import { readFieldDecisions } from "@/lib/data/document-decisions";
import {
  claimStagedFile,
  dropStagedFile,
  issueStagingTicket,
  retainDocument,
} from "@/lib/data/document-staging";
import {
  MutationConflictError,
  MutationNotFoundError,
  MutationRejectedError,
} from "@/lib/data/mutation-errors";
import { readAllPages } from "@/lib/data/pagination";
import { finiteNumber, nullableFiniteNumber } from "@/lib/data/row-validation";
import type {
  ScheduleCellView,
  ScheduleReviewPreview,
  ScheduleRunSummary,
  ScheduleUploadTicket,
} from "@/lib/data/schedule-document-contracts";
import { supabaseAdmin } from "@/lib/data/supabase-client";
import { MAX_RETAINED_DOCUMENT_FILE_BYTES } from "@/lib/validation/documents";

/**
 * REVUE D'UN ÉCHÉANCIER DOCUMENTAIRE — PERSISTANCE (B19)
 *
 * Même chemin que la liasse (`document-staging.ts`) et même modèle de lecture
 * (`document_extraction_*`), sans second modèle :
 *
 *   1. DÉPOSER ≠ LIRE ≠ ÉCRIRE UN FAIT. Ce dépôt n'écrit AUCUNE donnée canonique : ni
 *      `loan_schedules`, ni l'encours, ni le contrat. Rattacher une lecture validée à un prêt
 *      est B20.
 *   2. LA PIÈCE EST CONSERVÉE au coffre privé : la lecture doit rester vérifiable ensuite.
 *   3. LES CONTRÔLES SONT CALCULÉS EN BASE, sur les cellules persistées ; l'extracteur ne dit
 *      que quelles cellules comparer.
 *   4. UNE DÉCISION PORTE LA RÉVISION QU'ELLE A LUE ; un état périmé échoue en conflit.
 *   5. Les messages d'échec sont FIXES et rédigés ici : ils ne reprennent jamais le texte
 *      renvoyé par la base.
 */

type Row = Record<string, unknown>;

const CONTENT_TYPES = {
  CSV: "text/csv",
  XLSX: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
} as const;
const FIELD_CHUNK = 400;
const CHECK_CHUNK = 400;

function contentTypeFor(fileName: string): string {
  return fileName.toLowerCase().endsWith(".xlsx") ? CONTENT_TYPES.XLSX : CONTENT_TYPES.CSV;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function requireText(value: unknown, context: string): string {
  const read = text(value);
  if (read === null) throw new Error(`Colonne ${context} absente ou vide`);
  return read;
}

function unwrap<T>(result: { data: T | null; error: PostgrestError | null }, context: string): T {
  if (result.error) throw new Error(`Supabase ${context} : ${result.error.message}`);
  if (result.data === null) throw new Error(`Supabase ${context} : aucune donnée`);
  return result.data;
}

/** Montant en TEXTE décimal pour la base (ni nombre JSON, ni notation exponentielle). */
function decimalText(value: number | null): string | null {
  if (value === null) return null;
  if (!Number.isFinite(value)) throw new Error("Montant non fini");
  const fixed = value.toFixed(6);
  return fixed.replace(/0+$/, "").replace(/\.$/, "");
}

const RUN_STATUSES: readonly ExtractionRunStatus[] = [
  "EXTRACTED",
  "OCR_REQUIRED",
  "FAILED",
  "REVIEWED",
  "VALIDATED",
  "LINKED",
  "REJECTED",
];
const FIELD_STATUSES: readonly ExtractionFieldStatus[] = [
  "EXTRACTED",
  "REVIEWED",
  "CORRECTED",
  "REJECTED",
  "BLOCKED",
  "UNKNOWN_BOX",
];

function runStatus(value: unknown): ExtractionRunStatus {
  const found = RUN_STATUSES.find((status) => status === value);
  if (!found) throw new Error(`Statut de lecture inconnu : ${String(value)}`);
  return found;
}

function issuesOf(value: unknown): DocumentIssue[] {
  return Array.isArray(value) ? (value as DocumentIssue[]) : [];
}

export interface ScheduleDocumentRepository {
  issueTicket(input: {
    liabilityId: string;
    fileName: string;
    byteSize: number;
  }): Promise<ScheduleUploadTicket>;
  analyze(input: {
    liabilityId: string;
    ticketId: string;
    declaredCurrency: string | null;
  }): Promise<ScheduleReviewPreview>;
  getPreview(runId: string): Promise<ScheduleReviewPreview>;
  listRuns(liabilityId: string): Promise<ScheduleRunSummary[]>;
  decide(input: {
    fieldId: string;
    expectedRevision: number;
    decision: "review" | "correct" | "reject";
    value?: string;
    date?: string;
    reason?: string;
  }): Promise<ScheduleReviewPreview>;
  validate(runId: string): Promise<ScheduleReviewPreview>;
  rejectRun(runId: string, reason: string): Promise<ScheduleReviewPreview>;
}

class SupabaseScheduleDocumentRepository implements ScheduleDocumentRepository {
  constructor(private readonly user: string) {}

  private client() {
    return supabaseAdmin();
  }

  private async rpc(
    name: string,
    args: Record<string, unknown>,
    errors: Partial<Record<string, () => Error>> = {},
  ): Promise<unknown> {
    const result = await this.client().rpc(name, { p_user_id: this.user, ...args });
    if (result.error) {
      const mapped = errors[result.error.code];
      if (mapped) throw mapped();
      throw new Error(`Supabase ${name} : ${result.error.code}`);
    }
    return result.data;
  }

  private async liability(liabilityId: string): Promise<Row> {
    const row = unwrap(
      await this.client()
        .from("liabilities")
        .select("id, name, currency, principal, terms_status, archived")
        .eq("id", liabilityId)
        .eq("user_id", this.user)
        .maybeSingle(),
      "liabilities",
    ) as Row | null;
    if (!row) throw new MutationNotFoundError("Dette introuvable.");
    return row;
  }

  async issueTicket(input: {
    liabilityId: string;
    fileName: string;
    byteSize: number;
  }): Promise<ScheduleUploadTicket> {
    const liability = await this.liability(input.liabilityId);
    if (liability.archived === true)
      throw new MutationRejectedError("Dette archivée : aucun échéancier ne s'y importe.");
    return issueStagingTicket(this.client(), this.user, {
      fileName: input.fileName,
      byteSize: input.byteSize,
      contentType: contentTypeFor(input.fileName),
    });
  }

  async analyze(input: {
    liabilityId: string;
    ticketId: string;
    declaredCurrency: string | null;
  }): Promise<ScheduleReviewPreview> {
    const liability = await this.liability(input.liabilityId);
    const staged = await claimStagedFile(
      this.client(),
      this.user,
      input.ticketId,
      MAX_XLSX_BYTES,
      "echeancier.csv",
    );
    const fileHash = createHash("sha256").update(staged.bytes).digest("hex");
    const principal =
      liability.terms_status === "CONTRACT"
        ? nullableFiniteNumber(liability.principal, "liabilities.principal")
        : null;
    const reading = readSchedule({
      bytes: staged.bytes,
      fileName: staged.fileName,
      declaredCurrency: input.declaredCurrency,
      // Un capital à zéro n'est pas un capital connu : la complétude reste alors non jugée.
      contractPrincipal: principal !== null && principal > 0 ? principal : null,
    });
    const contentType = contentTypeFor(staged.fileName);

    const runId = requireText(
      await this.rpc(
        "lfo_open_document_extraction",
        {
          p_payload: {
            liability_id: input.liabilityId,
            document_family: reading.family,
            detection_basis: [],
            extractor: reading.extractor,
            extractor_version: reading.extractorVersion,
            schema_version: reading.schemaVersion,
            pdf_kind: "NOT_PDF",
            source_format: reading.sourceFormat,
            file_name: staged.fileName,
            file_hash: fileHash,
            file_size_bytes: staged.bytes.byteLength,
            content_type: contentType,
            staging_storage_path: staged.storagePath,
            status: reading.status,
            issues: reading.issues,
            currency: reading.currency,
            currency_source: reading.currencySource,
            layout: reading.layout,
            coverage: reading.coverage,
          },
        },
        {
          LF409: () =>
            new MutationConflictError(
              "Ce fichier a déjà été lu et validé pour cette dette : sa lecture existante reste consultable.",
            ),
          LF404: () => new MutationNotFoundError("Dette introuvable."),
          LF422: () => new MutationRejectedError("Lecture refusée pour cette dette."),
        },
      ),
      "document_extraction_runs.id",
    );

    for (let index = 0; index < reading.fields.length; index += FIELD_CHUNK) {
      await this.rpc("lfo_append_document_extraction_fields", {
        p_payload: {
          run_id: runId,
          fields: reading.fields
            .slice(index, index + FIELD_CHUNK)
            .map((field) => fieldPayload(field)),
        },
      });
    }
    for (let index = 0; index < reading.checks.length; index += CHECK_CHUNK) {
      await this.rpc("lfo_evaluate_document_extraction_checks", {
        p_payload: {
          run_id: runId,
          checks: reading.checks.slice(index, index + CHECK_CHUNK).map((check) => ({
            check_code: check.checkCode,
            label: check.label,
            severity: check.severity,
            tolerance: String(check.tolerance),
            left: check.left,
            right: check.right,
            message: check.message,
          })),
        },
      });
    }
    // Sans contrôle défini (colonnes absentes), les décomptes de la lecture sont tout de même
    // dérivés des cellules persistées.
    if (reading.checks.length === 0 && reading.fields.length > 0)
      await this.rpc("lfo_evaluate_document_extraction_checks", {
        p_payload: { run_id: runId, checks: [] },
      });

    // La pièce est conservée : elle doit rester consultable après la validation.
    await retainDocument(this.client(), this.user, {
      runId,
      fileName: staged.fileName,
      bytes: staged.bytes,
      fileHash,
      contentType,
      maxBytes: MAX_RETAINED_DOCUMENT_FILE_BYTES,
    });
    await dropStagedFile(this.client(), this.user, runId, staged.storagePath);
    return this.getPreview(runId);
  }

  private async readRun(runId: string): Promise<Row> {
    const row = unwrap(
      await this.client()
        .from("document_extraction_runs")
        .select("*")
        .eq("id", runId)
        .eq("user_id", this.user)
        .eq("document_family", "AMORTIZATION_SCHEDULE")
        .maybeSingle(),
      "document_extraction_runs",
    ) as Row | null;
    if (!row) throw new MutationNotFoundError("Lecture d'échéancier introuvable.");
    return row;
  }

  private async readCells(runId: string): Promise<Row[]> {
    const result = await readAllPages<Row, PostgrestError>(
      "document_extraction_fields",
      async (from, to) =>
        (await this.client()
          .from("document_extraction_fields")
          .select("*")
          .eq("user_id", this.user)
          .eq("run_id", runId)
          .order("row_number", { ascending: true })
          .order("box_code", { ascending: true })
          .range(from, to)) as { data: Row[] | null; error: PostgrestError | null },
    );
    return unwrap(result, "document_extraction_fields");
  }

  private async readChecks(runId: string): Promise<DocumentCheckView[]> {
    const result = await readAllPages<Row, PostgrestError>(
      "document_extraction_checks",
      async (from, to) =>
        (await this.client()
          .from("document_extraction_checks")
          .select("*")
          .eq("user_id", this.user)
          .eq("run_id", runId)
          .order("check_code", { ascending: true })
          .range(from, to)) as { data: Row[] | null; error: PostgrestError | null },
    );
    return unwrap(result, "document_extraction_checks").map((row) => {
      const operands = (row.operands ?? {}) as { left?: unknown; right?: unknown };
      return {
        checkCode: requireText(row.check_code, "check_code"),
        label: text(row.label),
        severity: row.severity === "BLOCKING" || row.severity === "INFO" ? row.severity : "WARNING",
        status: row.status === "PASSED" || row.status === "FAILED" ? row.status : "NOT_COMPUTABLE",
        expectedValue: nullableFiniteNumber(row.expected_value, "expected_value"),
        actualValue: nullableFiniteNumber(row.actual_value, "actual_value"),
        difference: nullableFiniteNumber(row.difference, "difference"),
        tolerance: finiteNumber(row.tolerance, "tolerance"),
        leftCodes: Array.isArray(operands.left) ? (operands.left as string[]) : [],
        rightCodes: Array.isArray(operands.right) ? (operands.right as string[]) : [],
        message: text(row.message),
      };
    });
  }

  private toCell(row: Row): ScheduleCellView {
    const status = FIELD_STATUSES.find((value) => value === row.validation_status) ?? "EXTRACTED";
    const normalizedValue = nullableFiniteNumber(row.normalized_value, "normalized_value");
    const userValue = nullableFiniteNumber(row.user_value, "user_value");
    const normalizedDate = text(row.normalized_date);
    const userDate = text(row.user_date);
    const issues = issuesOf(row.issues);
    const rejected = status === "REJECTED";
    const unit =
      row.unit === "DATE" || row.unit === "COUNT" || row.unit === "TEXT" ? row.unit : "MONEY";
    return {
      fieldId: requireText(row.id, "document_extraction_fields.id"),
      boxCode: requireText(row.box_code, "box_code"),
      rowNumber: finiteNumber(row.row_number, "row_number"),
      sheetName: text(row.sheet_name),
      columnKey: text(row.column_key) as ScheduleColumnKey | null,
      columnLabel: text(row.column_label),
      cellRef: text(row.cell_ref),
      unit,
      rawValue: text(row.raw_value),
      normalizedValue,
      normalizedDate,
      userValue,
      userDate,
      // La valeur RETENUE : correction, sinon lecture ; une cellule écartée n'en a plus.
      effectiveValue: rejected ? null : (userValue ?? normalizedValue),
      effectiveDate: rejected ? null : (userDate ?? normalizedDate),
      userReason: text(row.user_reason),
      validationStatus: status,
      fromFormula: issues.some((item) => item.code === "CELL_FROM_FORMULA"),
      decisionRevision: finiteNumber(row.decision_revision ?? 0, "decision_revision"),
      issues,
    };
  }

  private async existingSchedule(
    liabilityId: string,
    cells: readonly ScheduleCellView[],
  ): Promise<ScheduleReviewPreview["existingSchedule"]> {
    const rows = unwrap(
      await this.client()
        .from("loan_schedules")
        .select("due_date")
        .eq("user_id", this.user)
        .eq("liability_id", liabilityId)
        .order("due_date", { ascending: true }),
      "loan_schedules",
    ) as Row[];
    if (rows.length === 0) return null;
    const dates = rows.map((row) => String(row.due_date));
    const read = new Set(
      cells
        .filter((cell) => cell.columnKey === "dueDate" && cell.effectiveDate !== null)
        .map((cell) => cell.effectiveDate as string),
    );
    return {
      rowCount: rows.length,
      firstDueDate: dates[0] ?? null,
      lastDueDate: dates.at(-1) ?? null,
      overlapping: dates.filter((date) => read.has(date)).length,
    };
  }

  async getPreview(runId: string): Promise<ScheduleReviewPreview> {
    const run = await this.readRun(runId);
    const liabilityId = requireText(run.liability_id, "liability_id");
    const liability = await this.liability(liabilityId);
    const cells = (await this.readCells(runId)).map((row) => this.toCell(row));
    const checks = await this.readChecks(runId);
    return {
      runId,
      liabilityId,
      liabilityName: requireText(liability.name, "liabilities.name"),
      status: runStatus(run.status),
      sourceFormat: run.source_format === "XLSX" ? "XLSX" : "CSV",
      fileName: text(run.file_name),
      fileSizeBytes: nullableFiniteNumber(run.file_size_bytes, "file_size_bytes"),
      extractedAt: requireText(run.extracted_at, "extracted_at"),
      validatedAt: text(run.validated_at),
      reading: {
        extractor: requireText(run.extractor, "extractor"),
        extractorVersion: requireText(run.extractor_version, "extractor_version"),
        schemaVersion: requireText(run.schema_version, "schema_version"),
      },
      currency: text(run.currency)?.trim() ?? null,
      currencySource:
        run.currency_source === "FILE" || run.currency_source === "DECLARED"
          ? run.currency_source
          : null,
      layout: (run.layout ?? null) as ScheduleLayout | null,
      coverage: (run.coverage ?? null) as ScheduleCoverage | null,
      counts: {
        cells: cells.length,
        blocked: cells.filter((cell) => cell.validationStatus === "BLOCKED").length,
        corrected: cells.filter((cell) => cell.validationStatus === "CORRECTED").length,
        failedChecks: checks.filter((check) => check.status === "FAILED").length,
        notComputableChecks: checks.filter((check) => check.status === "NOT_COMPUTABLE").length,
      },
      cells,
      checks,
      issues: issuesOf(run.issues),
      decisions: await readFieldDecisions(this.client(), this.user, runId),
      totals: summarizeScheduleCells(
        cells.map((cell) => ({
          rowNumber: cell.rowNumber,
          columnKey: cell.columnKey,
          status: cell.validationStatus,
          effectiveValue: cell.effectiveValue,
        })),
      ),
      existingSchedule: await this.existingSchedule(liabilityId, cells),
      documentId: text(run.document_id),
      supersedesRunId: text(run.supersedes_run_id),
      stagingCleanupFailed: text(run.staging_cleanup_failed_at) !== null,
    };
  }

  async listRuns(liabilityId: string): Promise<ScheduleRunSummary[]> {
    const rows = unwrap(
      await this.client()
        .from("document_extraction_runs")
        .select(
          "id, status, source_format, file_name, extracted_at, coverage, failed_check_count, blocked_field_count, document_id",
        )
        .eq("user_id", this.user)
        .eq("liability_id", liabilityId)
        .eq("document_family", "AMORTIZATION_SCHEDULE")
        .order("extracted_at", { ascending: false })
        .limit(50),
      "document_extraction_runs",
    ) as Row[];
    return rows.map((row) => {
      const coverage = (row.coverage ?? null) as ScheduleCoverage | null;
      return {
        runId: requireText(row.id, "id"),
        status: runStatus(row.status),
        sourceFormat: row.source_format === "XLSX" ? "XLSX" : "CSV",
        fileName: text(row.file_name),
        extractedAt: requireText(row.extracted_at, "extracted_at"),
        completeness: coverage?.completeness ?? null,
        rowCount: coverage?.rowCount ?? null,
        firstDueDate: coverage?.firstDueDate ?? null,
        lastDueDate: coverage?.lastDueDate ?? null,
        failedChecks: finiteNumber(row.failed_check_count ?? 0, "failed_check_count"),
        blocked: finiteNumber(row.blocked_field_count ?? 0, "blocked_field_count"),
        documentId: text(row.document_id),
      };
    });
  }

  async decide(input: {
    fieldId: string;
    expectedRevision: number;
    decision: "review" | "correct" | "reject";
    value?: string;
    date?: string;
    reason?: string;
  }): Promise<ScheduleReviewPreview> {
    const field = unwrap(
      await this.client()
        .from("document_extraction_fields")
        .select("run_id")
        .eq("id", input.fieldId)
        .eq("user_id", this.user)
        .maybeSingle(),
      "document_extraction_fields",
    ) as Row | null;
    if (!field) throw new MutationNotFoundError("Cellule introuvable.");
    const runId = requireText(field.run_id, "run_id");
    // La cellule doit appartenir à une lecture d'échéancier : ce dépôt ne décide pas d'une
    // case de liasse.
    await this.readRun(runId);
    await this.rpc(
      "lfo_correct_document_extraction_field",
      {
        p_payload: {
          field_id: input.fieldId,
          action: input.decision,
          expected_revision: input.expectedRevision,
          ...(input.value !== undefined ? { user_value: input.value } : {}),
          ...(input.date !== undefined ? { user_date: input.date } : {}),
          ...(input.reason ? { reason: input.reason } : {}),
        },
      },
      {
        LF409: () =>
          new MutationConflictError(
            "Cette cellule a été décidée ailleurs depuis son affichage : la lecture a été rechargée, relisez-la avant de décider.",
          ),
        LF404: () => new MutationNotFoundError("Cellule introuvable."),
        LF422: () =>
          new MutationRejectedError(
            "Décision refusée : une correction porte un montant positif ou une date existante, et un motif.",
          ),
      },
    );
    return this.getPreview(runId);
  }

  async validate(runId: string): Promise<ScheduleReviewPreview> {
    await this.readRun(runId);
    const result = await this.client().rpc("lfo_validate_document_extraction", {
      p_user_id: this.user,
      p_run_id: runId,
    });
    if (result.error) {
      // Les deux refus de la validation sont des faits de la lecture, dits sans reprendre le
      // texte de la base.
      if (result.error.message.includes("illisible"))
        throw new MutationRejectedError(
          "Des cellules sont encore bloquées : corrigez-les ou écartez-les avant de valider la lecture.",
        );
      if (result.error.message.includes("bloquant"))
        throw new MutationRejectedError(
          "Un contrôle bloquant est en échec : la lecture ne se valide pas en l'état.",
        );
      throw new Error(`Supabase lfo_validate_document_extraction : ${result.error.code}`);
    }
    return this.getPreview(runId);
  }

  async rejectRun(runId: string, reason: string): Promise<ScheduleReviewPreview> {
    await this.readRun(runId);
    const result = await this.client().rpc("lfo_reject_document_extraction", {
      p_user_id: this.user,
      p_run_id: runId,
      p_reason: reason,
    });
    if (result.error) throw new MutationRejectedError("Cette lecture ne peut plus être écartée.");
    return this.getPreview(runId);
  }
}

function fieldPayload(field: TabularField): Record<string, unknown> {
  return {
    box_code: field.boxCode,
    occurrence: 0,
    label: field.columnLabel,
    raw_value: field.rawValue,
    normalized_value: decimalText(field.normalizedValue),
    normalized_date: field.normalizedDate,
    unit: field.unit,
    extraction_method: "TABULAR_CELL",
    // Une cellule lue sous une convention tranchée est sûre ; une cellule bloquée ne l'est pas.
    confidence: field.validationStatus === "BLOCKED" ? "LOW" : "HIGH",
    validation_status: field.validationStatus,
    issues: field.issues,
    sheet_name: field.sheetName,
    row_number: field.rowNumber,
    column_key: field.columnKey,
    column_label: field.columnLabel,
    cell_ref: field.cellRef,
  };
}

export async function getScheduleDocumentRepository(): Promise<ScheduleDocumentRepository> {
  const actor = await requireActor();
  return new SupabaseScheduleDocumentRepository(actor.userId);
}
