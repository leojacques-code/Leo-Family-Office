"use client";

import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { FileSpreadsheet, Upload } from "lucide-react";

import { Modal } from "@/components/ui";
import { formatDate } from "@/components/pages/shared";
import { ScheduleReview } from "@/components/pages/debt/schedule-review";
import { uploadToSignedStoragePath } from "@/lib/data/supabase-storage-browser";
import {
  SCHEDULE_ACCEPTED_EXTENSIONS,
  type ScheduleReviewPreview,
  type ScheduleRunSummary,
  type ScheduleUploadTicket,
} from "@/lib/data/schedule-document-contracts";
import type { Liability } from "@/lib/types";

/**
 * B19 : documents d'une dette. Section COMPACTE (registre D-UX-03) : la liste des lectures
 * d'échéancier, leur état et l'accès à la revue. La revue elle-même est l'exception où la
 * pièce devient centrale, et s'ouvre en plein écran.
 *
 * La lecture ouverte est portée par l'adresse (`?lecture=…`) : elle se retrouve après un
 * rechargement.
 */
const STATUS_LABELS: Record<ScheduleRunSummary["status"], string> = {
  EXTRACTED: "À examiner",
  OCR_REQUIRED: "Illisible",
  FAILED: "Lecture impossible",
  REVIEWED: "En revue",
  VALIDATED: "Lecture validée",
  LINKED: "Rattachée",
  REJECTED: "Écartée",
};
const COMPLETENESS_LABELS = {
  COMPLETE: "complet",
  PARTIAL: "extrait partiel",
  UNKNOWN: "complétude non vérifiable",
} as const;

const API = "/api/debt/schedule-documents";

function writeParam(runId: string | null) {
  const url = new URL(window.location.href);
  if (runId) url.searchParams.set("lecture", runId);
  else url.searchParams.delete("lecture");
  window.history.replaceState(window.history.state, "", url);
}

export function ScheduleDocuments({ loan }: { loan: Liability }) {
  const [runs, setRuns] = useState<ScheduleRunSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const params = useSearchParams();

  // Une lecture ouverte avant un rechargement est rouverte : elle est portée par l'adresse.
  const [openRun, setOpenRun] = useState<string | null>(() => params?.get("lecture") ?? null);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((current) => current + 1), []);

  // Même forme que les autres chargements de page : la mise à jour n'a lieu qu'APRÈS
  // l'attente, et un démontage l'annule.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch(`${API}?liability=${encodeURIComponent(loan.id)}`, {
          cache: "no-store",
        });
        const body = await response.json().catch(() => ({}));
        if (cancelled) return;
        if (!response.ok) {
          setListError(body.error ?? "Documents indisponibles");
          return;
        }
        setListError(null);
        setRuns(body.runs as ScheduleRunSummary[]);
      } catch {
        if (!cancelled) setListError("Documents indisponibles : connexion interrompue.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loan.id, version]);

  function open(runId: string | null) {
    setOpenRun(runId);
    writeParam(runId);
  }

  return (
    <section className="panel debt-documents" aria-label="Documents de la dette">
      <div className="panel-header">
        <div>
          <span className="eyebrow">Documents</span>
          <h2>Échéanciers déposés</h2>
        </div>
        <button
          className="button secondary compact"
          onClick={() => setImporting(true)}
          type="button"
        >
          <Upload aria-hidden="true" size={13} /> Importer un échéancier
        </button>
      </div>
      {listError ? (
        <p className="form-error" role="alert">
          {listError}
        </p>
      ) : runs === null ? (
        <p className="muted-copy">Chargement des documents…</p>
      ) : runs.length === 0 ? (
        <p className="muted-copy">
          Aucun échéancier déposé. Formats lus : CSV et XLSX ; les PDF restent à transcrire.
        </p>
      ) : (
        <ul className="debt-documents-list">
          {runs.map((run) => (
            <li key={run.runId}>
              <FileSpreadsheet aria-hidden="true" size={15} />
              <span className="debt-documents-name">
                <strong>{run.fileName ?? "Fichier sans nom"}</strong>
                <small>
                  {run.sourceFormat} · lu le {formatDate(run.extractedAt.slice(0, 10))}
                  {run.firstDueDate && run.lastDueDate
                    ? ` · ${formatDate(run.firstDueDate)} → ${formatDate(run.lastDueDate)}`
                    : ""}
                  {run.rowCount !== null ? ` · ${run.rowCount} échéances` : ""}
                  {run.completeness ? ` · ${COMPLETENESS_LABELS[run.completeness]}` : ""}
                </small>
              </span>
              <span className={`debt-documents-status status-${run.status.toLowerCase()}`}>
                {STATUS_LABELS[run.status]}
                {run.blocked > 0 ? ` · ${run.blocked} à corriger` : ""}
              </span>
              <button
                aria-label={`Ouvrir la lecture de ${run.fileName ?? "ce fichier"}`}
                className="button secondary compact"
                onClick={() => open(run.runId)}
                type="button"
              >
                Ouvrir
              </button>
            </li>
          ))}
        </ul>
      )}

      <ScheduleImport
        loan={loan}
        open={importing}
        onClose={() => setImporting(false)}
        onRead={(preview) => {
          setImporting(false);
          void refresh();
          open(preview.runId);
        }}
      />
      {openRun ? (
        <ScheduleReview
          runId={openRun}
          onClose={() => {
            open(null);
            void refresh();
          }}
        />
      ) : null}
    </section>
  );
}

function ScheduleImport({
  loan,
  open,
  onClose,
  onRead,
}: {
  loan: Liability;
  open: boolean;
  onClose: () => void;
  onRead: (preview: ScheduleReviewPreview) => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  // Devise DÉCLARÉE à l'import : celle de la dette est proposée, visible et modifiable. Une
  // dette sans devise ne propose rien.
  const [currency, setCurrency] = useState(loan.currency ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function post(body: Record<string, unknown>) {
    const response = await fetch(API, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error ?? "Requête refusée");
    return payload;
  }

  async function read(event: React.FormEvent) {
    event.preventDefault();
    if (!file) {
      setError("Choisissez un fichier CSV ou XLSX.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // 1. Le serveur émet un billet : c'est lui qui calcule le chemin de dépôt.
      const ticket = (await post({
        action: "ticket",
        liabilityId: loan.id,
        fileName: file.name,
        byteSize: file.size,
      })) as ScheduleUploadTicket;
      // 2. Le fichier va du navigateur au stockage privé, sans traverser la route.
      await uploadToSignedStoragePath({
        bucket: ticket.bucket,
        path: ticket.storagePath,
        token: ticket.token,
        file,
        contentType: ticket.contentType,
      });
      // 3. L'analyse ne reçoit que l'identifiant du billet.
      const preview = (await post({
        action: "analyze",
        liabilityId: loan.id,
        ticketId: ticket.ticketId,
        declaredCurrency: /^[A-Z]{3}$/.test(currency) ? currency : null,
      })) as ScheduleReviewPreview;
      setFile(null);
      onRead(preview);
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : "Lecture impossible");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Importer un échéancier"
      subtitle="Le fichier est lu, puis vous examinez chaque valeur. Rien n’est appliqué au prêt à cette étape."
    >
      <form className="form-grid" onSubmit={read}>
        <label className="full">
          Fichier de l’échéancier
          <input
            accept={SCHEDULE_ACCEPTED_EXTENSIONS.join(",")}
            className="text-input"
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            type="file"
          />
        </label>
        <small className="full field-hint">
          Formats lus : CSV et XLSX (une feuille). Les PDF et les scans ne sont pas encore lus.
        </small>
        <label className="full">
          Devise des montants du fichier
          <input
            aria-describedby="schedule-currency-hint"
            className="text-input"
            maxLength={3}
            onChange={(event) => setCurrency(event.target.value.toUpperCase())}
            value={currency}
          />
        </label>
        <small className="full field-hint" id="schedule-currency-hint">
          Utilisée seulement si le fichier ne l’indique pas. Laissée vide, les montants se lisent
          sans s’additionner.
        </small>
        {error ? (
          <p className="full form-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="full debt-draft-confirm">
          <button className="button secondary" onClick={onClose} type="button">
            Annuler
          </button>
          <button className="button primary" disabled={busy || !file} type="submit">
            {busy ? "Lecture…" : "Lire le fichier"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
