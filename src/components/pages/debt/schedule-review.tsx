"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { Modal } from "@/components/ui";
import { formatDate } from "@/components/pages/shared";
import { HelpTip } from "@/components/primitives/help-tip";
import { COLUMN_LABELS, SUMMED_COLUMNS } from "@/lib/acquisition/documents/schedule";
import type { DocumentIssue } from "@/lib/acquisition/documents/types";
import { formatCurrency } from "@/lib/presentation/currency";
import { parseNumberInput } from "@/lib/presentation/input-parse";
import type {
  ScheduleCellView,
  ScheduleReviewPreview,
} from "@/lib/data/schedule-document-contracts";

/**
 * B19 : REVUE D'UN ÉCHÉANCIER LU
 *
 * Exception assumée à la discrétion des Sources (registre D-UX-03) : pendant la revue, la
 * PIÈCE est centrale. Sur grand écran, la pièce (cellules telles que lues) et les candidats
 * se lisent côte à côte, et sélectionner d'un côté sélectionne de l'autre ; sur écran étroit,
 * deux vues alternées qui conservent la sélection.
 *
 * Aucune formule ici : les valeurs retenues, les contrôles et les totaux de l'extrait viennent
 * du serveur. Rien n'est appliqué au prêt : valider dit « la lecture est juste », le
 * rattachement au prêt est une décision distincte (B20).
 */
const API = "/api/debt/schedule-documents";

const STATUS_LABELS: Record<ScheduleCellView["validationStatus"], string> = {
  EXTRACTED: "Lue",
  REVIEWED: "Confirmée",
  CORRECTED: "Corrigée",
  REJECTED: "Écartée",
  BLOCKED: "À corriger",
  UNKNOWN_BOX: "Sans rôle",
};
const RUN_STATUS_LABELS: Record<ScheduleReviewPreview["status"], string> = {
  EXTRACTED: "À examiner",
  OCR_REQUIRED: "Illisible",
  FAILED: "Lecture impossible",
  REVIEWED: "En revue",
  VALIDATED: "Lecture validée",
  LINKED: "Rattachée au prêt",
  REJECTED: "Écartée",
};
const DECISION_LABELS = { REVIEW: "Confirmée", CORRECT: "Corrigée", REJECT: "Écartée" } as const;
const COMPLETENESS = {
  COMPLETE: "Échéancier complet",
  PARTIAL: "Extrait partiel",
  UNKNOWN: "Complétude non vérifiable",
} as const;

const PARTIAL_HELP = {
  definition:
    "Un extrait couvre une partie seulement du prêt : il commence après la première échéance, s’arrête avant le terme ou saute des échéances.",
  usage: "Savoir si les totaux affichés valent pour tout le prêt ou pour la seule période lue.",
  scope:
    "Complet seulement si le premier capital restant dû égale le capital emprunté du contrat et si le dernier vaut zéro, sans échéance manquante.",
  limits: "Aucun coût total du prêt n’est tiré d’un extrait.",
};
const NOT_COMPUTABLE_HELP = {
  definition:
    "Un contrôle non calculable n’a pas pu être fait : une des valeurs à comparer est absente du fichier, bloquée ou écartée.",
  usage: "Distinguer « vérifié et juste » de « pas vérifié ».",
  limits: "Il n’est jamais compté comme réussi. Une colonne absente ne vaut pas zéro.",
};
const TOTALS_HELP = {
  definition: "Somme, colonne par colonne, des valeurs retenues de l’extrait.",
  scope:
    "Les cellules vides, à corriger ou écartées ne sont pas comptées ; leur nombre est indiqué.",
  convention: "Valeur corrigée si elle existe, valeur lue sinon.",
  limits: "Ce n’est pas le coût total du prêt, sauf échéancier complet.",
};

function letterOf(cellRef: string | null): string | null {
  return cellRef ? cellRef.replace(/\d+$/, "") : null;
}

function displayValue(cell: ScheduleCellView, currency: string | null): string {
  if (cell.validationStatus === "REJECTED") return "Écartée";
  if (cell.unit === "DATE") return cell.effectiveDate ? formatDate(cell.effectiveDate) : "—";
  if (cell.unit === "MONEY")
    return cell.effectiveValue === null ? "—" : formatCurrency(cell.effectiveValue, currency);
  return cell.rawValue ?? "—";
}

function attention(cell: ScheduleCellView): boolean {
  return (
    cell.validationStatus === "BLOCKED" ||
    cell.issues.some((issue) => issue.severity === "ERROR" || issue.severity === "WARNING")
  );
}

export function ScheduleReview({ runId, onClose }: { runId: string; onClose: () => void }) {
  const [preview, setPreview] = useState<ScheduleReviewPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<"piece" | "candidats">("candidats");
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (isCancelled: () => boolean = () => false) => {
      try {
        const response = await fetch(`${API}?run=${encodeURIComponent(runId)}`, {
          cache: "no-store",
        });
        const body = await response.json().catch(() => ({}));
        if (isCancelled()) return;
        if (!response.ok) {
          setError(body.error ?? "Lecture introuvable");
          return;
        }
        setPreview(body as ScheduleReviewPreview);
      } catch {
        if (!isCancelled()) setError("Lecture indisponible : connexion interrompue.");
      }
    },
    [runId],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await load(() => cancelled);
    })();
    return () => {
      cancelled = true;
    };
  }, [load]);

  const cellsById = useMemo(
    () => new Map((preview?.cells ?? []).map((cell) => [cell.fieldId, cell])),
    [preview],
  );
  const rows = useMemo(() => {
    const byRow = new Map<number, Map<string, ScheduleCellView>>();
    for (const cell of preview?.cells ?? []) {
      const letter = letterOf(cell.cellRef);
      if (!letter) continue;
      const row = byRow.get(cell.rowNumber) ?? new Map<string, ScheduleCellView>();
      row.set(letter, cell);
      byRow.set(cell.rowNumber, row);
    }
    return [...byRow.entries()].sort((a, b) => a[0] - b[0]);
  }, [preview]);
  const toExamine = useMemo(() => (preview?.cells ?? []).filter(attention), [preview]);
  const failedChecks = (preview?.checks ?? []).filter((check) => check.status === "FAILED");

  // Sélection : celle de l'utilisateur tant qu'elle existe ; sinon la première cellule à
  // examiner, sinon la première date. DÉRIVÉE, jamais recopiée dans un état.
  const current =
    selected && cellsById.has(selected)
      ? selected
      : ((
          toExamine[0] ??
          preview?.cells.find((item) => item.columnKey === "dueDate") ??
          preview?.cells[0]
        )?.fieldId ?? null);
  const cell = current ? (cellsById.get(current) ?? null) : null;
  const editable =
    preview !== null && ["EXTRACTED", "REVIEWED", "VALIDATED"].includes(preview.status);

  async function command(body: Record<string, unknown>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(API, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(payload.error ?? "Décision refusée");
        // Conflit : l'état affiché est périmé, il est relu ; la saisie reste dans le panneau.
        if (response.status === 409) await load();
        return false;
      }
      setPreview(payload as ScheduleReviewPreview);
      return true;
    } catch {
      setError("Décision impossible : connexion interrompue.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  const title = preview?.fileName ? `Revue : ${preview.fileName}` : "Revue de l’échéancier";
  return (
    <Modal
      open
      full
      onClose={onClose}
      title={title}
      subtitle={preview ? `Dette : ${preview.liabilityName}` : undefined}
    >
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {!preview ? (
        <p className="muted-copy">Chargement de la lecture…</p>
      ) : (
        <div className="schedule-review" data-view={view}>
          <ReadingBar preview={preview} failedChecks={failedChecks.length} />
          <div className="schedule-review-switch" role="tablist" aria-label="Vue de la revue">
            <button
              aria-selected={view === "piece"}
              className="button secondary compact"
              onClick={() => setView("piece")}
              role="tab"
              type="button"
            >
              Pièce
            </button>
            <button
              aria-selected={view === "candidats"}
              className="button secondary compact"
              onClick={() => setView("candidats")}
              role="tab"
              type="button"
            >
              Valeurs lues
            </button>
          </div>
          <div className="schedule-review-panes">
            <section className="schedule-piece" aria-label="Pièce telle que lue">
              <PieceGrid
                preview={preview}
                rows={rows}
                selected={current}
                onSelect={(id) => setSelected(id)}
              />
            </section>
            <section className="schedule-candidates" aria-label="Valeurs lues et décisions">
              {toExamine.length > 0 || failedChecks.length > 0 ? (
                <details className="schedule-attention" open>
                  <summary>
                    À examiner ({toExamine.length} cellule{toExamine.length > 1 ? "s" : ""}
                    {failedChecks.length > 0
                      ? `, ${failedChecks.length} contrôle${failedChecks.length > 1 ? "s" : ""} en écart`
                      : ""}
                    )
                  </summary>
                  <ul>
                    {toExamine.slice(0, 50).map((item) => (
                      <li key={item.fieldId}>
                        <button
                          className="link-button"
                          onClick={() => setSelected(item.fieldId)}
                          type="button"
                        >
                          Ligne {item.rowNumber} · {columnName(item)} :{" "}
                          {item.issues[0]?.message ?? STATUS_LABELS[item.validationStatus]}
                        </button>
                      </li>
                    ))}
                    {failedChecks.slice(0, 20).map((check) => (
                      <li key={check.checkCode}>
                        {check.label} : écart de{" "}
                        {formatCurrency(Math.abs(check.difference ?? 0), preview.currency)}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
              {cell ? (
                <CellPanel
                  key={`${cell.fieldId}:${cell.decisionRevision}`}
                  cell={cell}
                  preview={preview}
                  busy={busy}
                  editable={editable}
                  onDecide={(body) => command({ action: "decide", fieldId: cell.fieldId, ...body })}
                />
              ) : null}
              <RowsTable
                preview={preview}
                rows={rows}
                selected={current}
                onSelect={(id) => setSelected(id)}
              />
            </section>
          </div>
          <Synthesis
            preview={preview}
            busy={busy}
            onValidate={() => command({ action: "validate", runId })}
            onRejectRun={(reason) => command({ action: "reject-run", runId, reason })}
            onClose={onClose}
          />
        </div>
      )}
    </Modal>
  );
}

function columnName(cell: ScheduleCellView): string {
  return cell.columnKey ? COLUMN_LABELS[cell.columnKey] : (cell.columnLabel ?? "Colonne");
}

function ReadingBar({
  preview,
  failedChecks,
}: {
  preview: ScheduleReviewPreview;
  failedChecks: number;
}) {
  const coverage = preview.coverage;
  return (
    <dl className="schedule-reading-bar">
      <div>
        <dt>État</dt>
        <dd>{RUN_STATUS_LABELS[preview.status]}</dd>
      </div>
      <div>
        <dt>Pièce</dt>
        <dd>
          {preview.sourceFormat}
          {preview.layout?.sheetName ? ` · feuille « ${preview.layout.sheetName} »` : ""}
        </dd>
      </div>
      <div>
        <dt>Devise</dt>
        <dd>
          {preview.currency
            ? `${preview.currency} (${preview.currencySource === "FILE" ? "lue" : "déclarée"})`
            : "Non déclarée"}
        </dd>
      </div>
      {coverage ? (
        <div>
          <dt>Période</dt>
          <dd>
            {coverage.firstDueDate && coverage.lastDueDate
              ? `${formatDate(coverage.firstDueDate)} → ${formatDate(coverage.lastDueDate)}`
              : "Inconnue"}{" "}
            · {coverage.rowCount} échéances
          </dd>
        </div>
      ) : null}
      {coverage ? (
        <div>
          <dt>
            Couverture <HelpTip label="Extrait partiel" content={PARTIAL_HELP} />
          </dt>
          <dd className={coverage.completeness === "PARTIAL" ? "warning-text" : undefined}>
            {COMPLETENESS[coverage.completeness]}
          </dd>
        </div>
      ) : null}
      <div>
        <dt>
          Contrôles <HelpTip label="Contrôle non calculable" content={NOT_COMPUTABLE_HELP} />
        </dt>
        <dd>
          {failedChecks} en écart · {preview.counts.notComputableChecks} non calculables
        </dd>
      </div>
      <div>
        <dt>Lecture</dt>
        <dd>
          {preview.reading.extractor} v{preview.reading.extractorVersion}
        </dd>
      </div>
    </dl>
  );
}

function PieceGrid({
  preview,
  rows,
  selected,
  onSelect,
}: {
  preview: ScheduleReviewPreview;
  rows: Array<[number, Map<string, ScheduleCellView>]>;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const layout = preview.layout;
  if (!layout) return <p className="muted-copy">Gabarit du fichier non lu.</p>;
  const letters = layout.columns.map((column) => column.letter);
  const plain = (rowNumber: number, cells: string[], kind: string) => (
    <tr key={`${kind}-${rowNumber}`} className={`piece-${kind}`}>
      <th scope="row">{rowNumber}</th>
      {letters.map((letter, index) => (
        <td key={letter}>{cells[index] ?? ""}</td>
      ))}
    </tr>
  );
  return (
    <div className="schedule-piece-scroll">
      <table className="schedule-piece-table">
        <thead>
          <tr>
            <th scope="col" aria-label="Ligne" />
            {letters.map((letter) => (
              <th key={letter} scope="col">
                {letter}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {layout.preamble.map((row) => plain(row.rowNumber, row.cells, "preamble"))}
          <tr className="piece-header">
            <th scope="row">{layout.headerRowNumber}</th>
            {layout.columns.map((column) => (
              <td key={column.letter} title={column.key ? COLUMN_LABELS[column.key] : "Sans rôle"}>
                {column.label}
              </td>
            ))}
          </tr>
          {rows.map(([rowNumber, cells]) => (
            <tr key={rowNumber}>
              <th scope="row">{rowNumber}</th>
              {letters.map((letter) => {
                const cell = cells.get(letter);
                if (!cell) return <td key={letter} />;
                return (
                  <td
                    key={letter}
                    className={`piece-cell status-${cell.validationStatus.toLowerCase()}${
                      cell.fieldId === selected ? " selected" : ""
                    }`}
                  >
                    <button
                      aria-label={`Cellule ${cell.cellRef} : ${cell.rawValue ?? "vide"}`}
                      aria-pressed={cell.fieldId === selected}
                      onClick={() => onSelect(cell.fieldId)}
                      type="button"
                    >
                      {cell.rawValue ?? ""}
                      {cell.fromFormula ? <sup aria-hidden="true">ƒ</sup> : null}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
          {layout.footer.map((row) => plain(row.rowNumber, row.cells, "footer"))}
        </tbody>
      </table>
    </div>
  );
}

function RowsTable({
  preview,
  rows,
  selected,
  onSelect,
}: {
  preview: ScheduleReviewPreview;
  rows: Array<[number, Map<string, ScheduleCellView>]>;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const keyed = (preview.layout?.columns ?? []).filter((column) => column.key !== null);
  return (
    <div className="schedule-rows-scroll">
      <table className="schedule-rows-table">
        <caption className="sr-only">Valeurs retenues par échéance</caption>
        <thead>
          <tr>
            <th scope="col">Ligne</th>
            {keyed.map((column) => (
              <th key={column.letter} scope="col">
                {COLUMN_LABELS[column.key!]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(([rowNumber, cells]) => (
            <tr key={rowNumber}>
              <th scope="row">{rowNumber}</th>
              {keyed.map((column) => {
                const cell = cells.get(column.letter);
                if (!cell) return <td key={column.letter}>—</td>;
                return (
                  <td
                    key={column.letter}
                    className={`status-${cell.validationStatus.toLowerCase()}${
                      cell.fieldId === selected ? " selected" : ""
                    }`}
                  >
                    <button
                      aria-label={`${COLUMN_LABELS[column.key!]}, ligne ${rowNumber} : ${displayValue(cell, preview.currency)}`}
                      aria-pressed={cell.fieldId === selected}
                      onClick={() => onSelect(cell.fieldId)}
                      type="button"
                    >
                      {displayValue(cell, preview.currency)}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function IssueLines({ issues }: { issues: DocumentIssue[] }) {
  if (issues.length === 0) return null;
  return (
    <ul className="schedule-issues">
      {issues.map((issue, index) => (
        <li key={index} className={`issue-${issue.severity.toLowerCase()}`}>
          {issue.message}
        </li>
      ))}
    </ul>
  );
}

function CellPanel({
  cell,
  preview,
  busy,
  editable,
  onDecide,
}: {
  cell: ScheduleCellView;
  preview: ScheduleReviewPreview;
  busy: boolean;
  editable: boolean;
  onDecide: (body: Record<string, unknown>) => Promise<boolean>;
}) {
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const history = preview.decisions[cell.fieldId] ?? [];
  const decidable = editable && cell.columnKey !== null && cell.unit !== "TEXT";

  async function correct() {
    if (!reason.trim()) {
      setProblem("Indiquez le motif de la correction.");
      return;
    }
    let payload: Record<string, unknown>;
    if (cell.unit === "DATE") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        setProblem("Choisissez la date retenue.");
        return;
      }
      payload = { date: value };
    } else {
      const parsed = parseNumberInput(value);
      if (parsed.state !== "VALID" || parsed.value === null || parsed.value < 0) {
        setProblem("Saisissez un montant positif ou nul, par exemple 1 234,56.");
        return;
      }
      payload = { value: parsed.value.toFixed(6).replace(/0+$/, "").replace(/\.$/, "") };
    }
    setProblem(null);
    await onDecide({
      decision: "correct",
      expectedRevision: cell.decisionRevision,
      reason: reason.trim(),
      ...payload,
    });
  }

  return (
    <article className="schedule-cell-panel" aria-label={`Cellule ${cell.cellRef ?? ""}`}>
      <header>
        <strong>
          {columnName(cell)} · ligne {cell.rowNumber}
        </strong>
        <span className={`schedule-cell-status status-${cell.validationStatus.toLowerCase()}`}>
          {STATUS_LABELS[cell.validationStatus]}
        </span>
      </header>
      <dl>
        <div>
          <dt>Imprimé</dt>
          <dd>{cell.rawValue ?? "Cellule vide : rien n’est déclaré"}</dd>
        </div>
        <div>
          <dt>Retenu</dt>
          <dd>
            {displayValue(cell, preview.currency)}
            {cell.unit === "MONEY" && !preview.currency ? " (devise non déclarée)" : ""}
          </dd>
        </div>
        <div>
          <dt>Emplacement</dt>
          <dd>
            {cell.sheetName ? `Feuille « ${cell.sheetName} », ` : ""}cellule {cell.cellRef}, colonne
            « {cell.columnLabel} »
          </dd>
        </div>
        {cell.userReason ? (
          <div>
            <dt>Motif</dt>
            <dd>{cell.userReason}</dd>
          </div>
        ) : null}
      </dl>
      <IssueLines issues={cell.issues} />
      {decidable ? (
        <div className="schedule-cell-actions">
          <label>
            {cell.unit === "DATE"
              ? "Date retenue"
              : `Montant retenu (${preview.currency ?? "devise non déclarée"})`}
            <input
              className="text-input"
              inputMode={cell.unit === "DATE" ? undefined : "decimal"}
              onChange={(event) => setValue(event.target.value)}
              type={cell.unit === "DATE" ? "date" : "text"}
              value={value}
            />
          </label>
          <label>
            Motif
            <input
              className="text-input"
              maxLength={500}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Obligatoire pour corriger ou écarter"
              value={reason}
            />
          </label>
          {problem ? (
            <p className="form-error" role="alert">
              {problem}
            </p>
          ) : null}
          <div className="debt-draft-confirm">
            <button
              className="button secondary compact"
              disabled={busy || cell.validationStatus === "BLOCKED"}
              onClick={() =>
                void onDecide({ decision: "review", expectedRevision: cell.decisionRevision })
              }
              type="button"
            >
              Confirmer la lecture
            </button>
            <button
              className="button secondary compact"
              disabled={busy}
              onClick={() => void correct()}
              type="button"
            >
              Corriger
            </button>
            <button
              className="button secondary compact"
              disabled={busy}
              onClick={() => {
                if (!reason.trim()) {
                  setProblem("Indiquez le motif pour écarter la cellule.");
                  return;
                }
                setProblem(null);
                void onDecide({
                  decision: "reject",
                  expectedRevision: cell.decisionRevision,
                  reason: reason.trim(),
                });
              }}
              type="button"
            >
              Écarter
            </button>
          </div>
        </div>
      ) : null}
      {history.length > 0 ? (
        <details className="schedule-cell-history">
          <summary>Historique ({history.length})</summary>
          <ol>
            {history.map((decision) => (
              <li key={decision.decisionNo}>
                {DECISION_LABELS[decision.action]} le{" "}
                {new Date(decision.decidedAt).toLocaleString("fr-FR", {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
                {decision.after.value !== null || decision.after.date !== null
                  ? ` · ${decision.before.value ?? decision.before.date ?? "valeur lue"} → ${
                      decision.after.value ?? decision.after.date
                    }`
                  : ""}
                {decision.reason ? ` · ${decision.reason}` : ""}
              </li>
            ))}
          </ol>
        </details>
      ) : null}
    </article>
  );
}

function Synthesis({
  preview,
  busy,
  onValidate,
  onRejectRun,
  onClose,
}: {
  preview: ScheduleReviewPreview;
  busy: boolean;
  onValidate: () => Promise<boolean>;
  onRejectRun: (reason: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const blocked = preview.counts.blocked;
  const open = ["EXTRACTED", "REVIEWED"].includes(preview.status);
  const partial = preview.coverage?.completeness !== "COMPLETE";
  return (
    <section className="schedule-synthesis" aria-label="Synthèse avant validation">
      <h3>
        Totaux {partial ? "de l’extrait" : "de l’échéancier"}{" "}
        <HelpTip label="Totaux de l’extrait" content={TOTALS_HELP} />
      </h3>
      <dl className="schedule-totals">
        {SUMMED_COLUMNS.map((key) => {
          const total = preview.totals[key];
          return (
            <div key={key}>
              <dt>{COLUMN_LABELS[key]}</dt>
              <dd>
                {total.total === null
                  ? total.counted === 0 && total.missing === 0
                    ? "Colonne absente"
                    : "Non calculable"
                  : formatCurrency(total.total, preview.currency)}
                {total.missing > 0 ? (
                  <small> · {total.missing} cellule(s) non comptée(s)</small>
                ) : null}
              </dd>
            </div>
          );
        })}
      </dl>
      {preview.existingSchedule ? (
        <p className="warning-text">
          Un échéancier de {preview.existingSchedule.rowCount} lignes est déjà enregistré sur cette
          dette ({formatDate(preview.existingSchedule.firstDueDate ?? "")} →{" "}
          {formatDate(preview.existingSchedule.lastDueDate ?? "")}),{" "}
          {preview.existingSchedule.overlapping} date(s) en commun. Le remplacer sera une décision
          distincte.
        </p>
      ) : null}
      <p className="muted-copy">
        Valider dit que la lecture est juste. Rien n’est appliqué au prêt à cette étape : le
        rattachement à l’échéancier de la dette se décide ensuite.
      </p>
      {open ? (
        <div className="debt-draft-confirm">
          {blocked > 0 ? (
            <span className="warning-text">
              {blocked} cellule(s) à corriger ou écarter avant de valider.
            </span>
          ) : null}
          <button
            className="button primary"
            disabled={busy || blocked > 0}
            onClick={() => void onValidate()}
            type="button"
          >
            Valider cette lecture
          </button>
          {rejecting ? (
            <>
              <label>
                Motif
                <input
                  className="text-input"
                  maxLength={500}
                  onChange={(event) => setReason(event.target.value)}
                  value={reason}
                />
              </label>
              <button
                className="button secondary"
                disabled={busy || !reason.trim()}
                onClick={() => void onRejectRun(reason.trim())}
                type="button"
              >
                Confirmer l’abandon
              </button>
            </>
          ) : (
            <button className="button secondary" onClick={() => setRejecting(true)} type="button">
              Écarter cette lecture
            </button>
          )}
        </div>
      ) : (
        <div className="debt-draft-confirm">
          <span>{RUN_STATUS_LABELS[preview.status]}.</span>
          <button className="button secondary" onClick={onClose} type="button">
            Retour à la dette
          </button>
        </div>
      )}
    </section>
  );
}
