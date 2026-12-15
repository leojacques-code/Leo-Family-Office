import { NextResponse } from "next/server";
import { requireAuthenticated } from "@/lib/auth";
import {
  MutationConflictError,
  MutationNotFoundError,
  MutationRejectedError,
} from "@/lib/data/mutation-errors";
import { getScheduleDocumentRepository } from "@/lib/data/schedule-document-repository";
import { API_HEADERS } from "@/lib/http";
import { decisionProblem, scheduleCommandSchema } from "@/lib/validation/schedule-documents";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * REVUE D'UN ÉCHÉANCIER DOCUMENTAIRE (B19) — SEULE PORTE SERVEUR
 *
 * Le fichier ne traverse JAMAIS cette route : il va du navigateur au stockage privé avec un
 * billet émis ici, et l'analyse ne reçoit que l'identifiant du billet.
 *
 *   POST { action: "ticket" }      → billet de dépôt (CSV ou XLSX)
 *   POST { action: "analyze" }     → lecture en candidats, AUCUNE écriture canonique
 *   POST { action: "decide" }      → confirmer, corriger ou écarter une cellule (révision attendue)
 *   POST { action: "validate" }    → valider la LECTURE (le rattachement au prêt est B20)
 *   POST { action: "reject-run" }  → écarter une lecture, motif requis
 *   GET  ?run=…                    → revue complète d'une lecture
 *   GET  ?liability=…              → lectures d'une dette
 */
function failure(error: unknown, fallback: string) {
  if (error instanceof MutationConflictError)
    return NextResponse.json(
      { error: error.message, code: "CONFLICT" },
      { status: 409, headers: API_HEADERS },
    );
  if (error instanceof MutationNotFoundError)
    return NextResponse.json(
      { error: error.message, code: "NOT_FOUND" },
      { status: 404, headers: API_HEADERS },
    );
  if (error instanceof MutationRejectedError)
    return NextResponse.json(
      { error: error.message, code: "REJECTED" },
      { status: 422, headers: API_HEADERS },
    );
  const unauthorized = error instanceof Error && error.message === "UNAUTHORIZED";
  // Ni le contenu d'une pièce ni un message de la base n'entrent dans le journal.
  if (!unauthorized)
    console.error("lfo.schedule-documents.failure", { fallback, at: new Date().toISOString() });
  return NextResponse.json(
    { error: unauthorized ? "Non authentifié" : fallback },
    { status: unauthorized ? 401 : 500, headers: API_HEADERS },
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request) {
  try {
    await requireAuthenticated();
    const params = new URL(request.url).searchParams;
    const repository = await getScheduleDocumentRepository();
    const run = params.get("run");
    if (run !== null) {
      if (!UUID.test(run))
        return NextResponse.json(
          { error: "Lecture invalide" },
          { status: 400, headers: API_HEADERS },
        );
      return NextResponse.json(await repository.getPreview(run), { headers: API_HEADERS });
    }
    const liability = params.get("liability");
    if (liability !== null && UUID.test(liability))
      return NextResponse.json(
        { runs: await repository.listRuns(liability) },
        { headers: API_HEADERS },
      );
    return NextResponse.json({ error: "Paramètre attendu" }, { status: 400, headers: API_HEADERS });
  } catch (error) {
    return failure(error, "Lecture de l'échéancier impossible");
  }
}

export async function POST(request: Request) {
  try {
    await requireAuthenticated();
    const parsed = scheduleCommandSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success)
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? "Commande invalide" },
        { status: 400, headers: API_HEADERS },
      );
    const problem = decisionProblem(parsed.data);
    if (problem)
      return NextResponse.json({ error: problem }, { status: 400, headers: API_HEADERS });
    const repository = await getScheduleDocumentRepository();
    const command = parsed.data;
    switch (command.action) {
      case "ticket":
        return NextResponse.json(await repository.issueTicket(command), {
          status: 201,
          headers: API_HEADERS,
        });
      case "analyze":
        return NextResponse.json(await repository.analyze(command), {
          status: 201,
          headers: API_HEADERS,
        });
      case "decide":
        return NextResponse.json(
          await repository.decide({
            fieldId: command.fieldId,
            expectedRevision: command.expectedRevision,
            decision: command.decision,
            value: command.value,
            date: command.date,
            reason: command.reason,
          }),
          { headers: API_HEADERS },
        );
      case "validate":
        return NextResponse.json(await repository.validate(command.runId), {
          headers: API_HEADERS,
        });
      case "reject-run":
        return NextResponse.json(await repository.rejectRun(command.runId, command.reason), {
          headers: API_HEADERS,
        });
    }
  } catch (error) {
    return failure(error, "Commande sur l'échéancier impossible");
  }
}
