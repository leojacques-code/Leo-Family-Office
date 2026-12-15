import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { DocumentDecisionView } from "@/lib/data/document-contracts";

/**
 * Historique des décisions par case (`document_field_decisions`), commun à toutes les
 * familles documentaires. Lecture seule : les décisions s'écrivent par
 * `lfo_correct_document_extraction_field`, jamais ici.
 */
type Row = Record<string, unknown>;

function stateOf(value: unknown): DocumentDecisionView["before"] {
  const state = (typeof value === "object" && value !== null ? value : {}) as Row;
  const str = (key: string) => (typeof state[key] === "string" ? (state[key] as string) : null);
  return { status: str("validation_status"), value: str("user_value"), date: str("user_date") };
}

export async function readFieldDecisions(
  client: SupabaseClient,
  user: string,
  runId: string,
): Promise<Record<string, DocumentDecisionView[]>> {
  const result = await client
    .from("document_field_decisions")
    .select("field_id, decision_no, action, before_state, after_state, reason, decided_at")
    .eq("user_id", user)
    .eq("run_id", runId)
    .order("decided_at", { ascending: true })
    .order("decision_no", { ascending: true });
  if (result.error) throw new Error(`Supabase document_field_decisions : ${result.error.message}`);
  const byField: Record<string, DocumentDecisionView[]> = {};
  for (const row of (result.data ?? []) as Row[]) {
    const fieldId = String(row.field_id);
    (byField[fieldId] ??= []).push({
      decisionNo: Number(row.decision_no),
      action: row.action === "CORRECT" || row.action === "REJECT" ? row.action : "REVIEW",
      before: stateOf(row.before_state),
      after: stateOf(row.after_state),
      reason: typeof row.reason === "string" ? row.reason : null,
      decidedAt: String(row.decided_at),
    });
  }
  return byField;
}
