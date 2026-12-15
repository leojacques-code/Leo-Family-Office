/**
 * CONTRATS DE TRANSPORT — REVUE D'UN ÉCHÉANCIER DOCUMENTAIRE (B19)
 *
 * Ce que l'écran de revue a besoin de savoir, et rien d'autre. Aucun contenu de fichier ne
 * circule par ces types : la pièce va du navigateur au stockage privé, et la route ne reçoit
 * qu'une référence émise par le serveur.
 */
import type {
  ScheduleColumnKey,
  ScheduleColumnTotal,
  ScheduleCoverage,
  ScheduleLayout,
  SummedColumn,
} from "@/lib/acquisition/documents/schedule";
import type {
  DocumentIssue,
  ExtractionFieldStatus,
  ExtractionRunStatus,
} from "@/lib/acquisition/documents/types";
import type { DocumentCheckView, DocumentDecisionView } from "@/lib/data/document-contracts";

export const SCHEDULE_ACCEPTED_EXTENSIONS = [".csv", ".xlsx"] as const;

/** Une cellule candidate, localisée, avec sa valeur lue et sa valeur retenue. */
export interface ScheduleCellView {
  fieldId: string;
  boxCode: string;
  rowNumber: number;
  sheetName: string | null;
  columnKey: ScheduleColumnKey | null;
  /** En-tête tel qu'imprimé. */
  columnLabel: string | null;
  cellRef: string | null;
  unit: "MONEY" | "DATE" | "COUNT" | "TEXT";
  rawValue: string | null;
  normalizedValue: number | null;
  normalizedDate: string | null;
  userValue: number | null;
  userDate: string | null;
  /** Valeur RETENUE : la correction si elle existe, la lecture sinon ; `null` si écartée. */
  effectiveValue: number | null;
  effectiveDate: string | null;
  userReason: string | null;
  validationStatus: ExtractionFieldStatus;
  /** Cellule issue d'une formule du classeur (valeur en cache). */
  fromFormula: boolean;
  decisionRevision: number;
  issues: DocumentIssue[];
}

export interface ScheduleReviewPreview {
  runId: string;
  liabilityId: string;
  liabilityName: string;
  status: ExtractionRunStatus;
  sourceFormat: "CSV" | "XLSX";
  fileName: string | null;
  fileSizeBytes: number | null;
  extractedAt: string;
  validatedAt: string | null;
  reading: { extractor: string; extractorVersion: string; schemaVersion: string };
  currency: string | null;
  currencySource: "FILE" | "DECLARED" | null;
  layout: ScheduleLayout | null;
  coverage: ScheduleCoverage | null;
  counts: {
    cells: number;
    blocked: number;
    corrected: number;
    failedChecks: number;
    notComputableChecks: number;
  };
  cells: ScheduleCellView[];
  checks: DocumentCheckView[];
  issues: DocumentIssue[];
  decisions: Record<string, DocumentDecisionView[]>;
  /** Totaux de l'EXTRAIT par composant, sur les seules cellules retenues. */
  totals: Record<SummedColumn, ScheduleColumnTotal>;
  /** Échéancier déjà enregistré sur la dette : le remplacer est une décision de B20. */
  existingSchedule: {
    rowCount: number;
    firstDueDate: string | null;
    lastDueDate: string | null;
    overlapping: number;
  } | null;
  documentId: string | null;
  supersedesRunId: string | null;
  stagingCleanupFailed: boolean;
}

export interface ScheduleRunSummary {
  runId: string;
  status: ExtractionRunStatus;
  sourceFormat: "CSV" | "XLSX";
  fileName: string | null;
  extractedAt: string;
  completeness: ScheduleCoverage["completeness"] | null;
  rowCount: number | null;
  firstDueDate: string | null;
  lastDueDate: string | null;
  failedChecks: number;
  blocked: number;
  documentId: string | null;
}

export interface ScheduleUploadTicket {
  ticketId: string;
  bucket: string;
  storagePath: string;
  token: string;
  contentType: string;
  expiresAt: string;
}
