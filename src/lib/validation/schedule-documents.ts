/**
 * Validation des entrées de la revue d'échéancier (B19). Les montants voyagent en TEXTE
 * décimal : la base refuse nombre JSON, notation exponentielle et NaN.
 */
import { z } from "zod";

import { MAX_XLSX_BYTES } from "@/lib/acquisition/xlsx";
import { SCHEDULE_ACCEPTED_EXTENSIONS } from "@/lib/data/schedule-document-contracts";

const uuid = z.string().uuid();
const decimal = z.string().regex(/^[0-9]{1,14}(\.[0-9]{1,6})?$/, "Montant décimal positif attendu");
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date AAAA-MM-JJ attendue");

export const scheduleCommandSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("ticket"),
      liabilityId: uuid,
      fileName: z
        .string()
        .min(1)
        .max(240)
        .refine(
          (value) =>
            SCHEDULE_ACCEPTED_EXTENSIONS.some((extension) =>
              value.toLowerCase().endsWith(extension),
            ),
          `Formats lus : ${SCHEDULE_ACCEPTED_EXTENSIONS.join(", ")}. Les PDF restent à transcrire.`,
        ),
      byteSize: z.number().int().positive().max(MAX_XLSX_BYTES),
    })
    .strict(),
  z
    .object({
      action: z.literal("analyze"),
      liabilityId: uuid,
      ticketId: uuid,
      // Devise DÉCLARÉE à l'import, proposée depuis la dette et visible. `null` = non déclarée.
      declaredCurrency: z
        .string()
        .regex(/^[A-Z]{3}$/)
        .nullable(),
    })
    .strict(),
  z
    .object({
      action: z.literal("decide"),
      fieldId: uuid,
      expectedRevision: z.number().int().min(0),
      decision: z.enum(["review", "correct", "reject"]),
      value: decimal.optional(),
      date: isoDate.optional(),
      reason: z.string().trim().max(500).optional(),
    })
    .strict(),
  z.object({ action: z.literal("validate"), runId: uuid }).strict(),
  z
    .object({
      action: z.literal("reject-run"),
      runId: uuid,
      reason: z.string().trim().min(1).max(500),
    })
    .strict(),
]);

/**
 * Règles qui portent sur plusieurs champs d'une décision. Hors du `discriminatedUnion`, qui
 * n'accepte que des objets sans raffinement.
 */
export function decisionProblem(command: ScheduleCommand): string | null {
  if (command.action !== "decide") return null;
  if (command.decision === "correct" && command.value === undefined && command.date === undefined)
    return "Une correction porte une valeur : pour écarter la cellule, choisissez « Écarter ».";
  if (command.decision !== "correct" && (command.value !== undefined || command.date !== undefined))
    return "Seule une correction porte une valeur.";
  if (command.decision !== "review" && (command.reason ?? "").length === 0)
    return "Indiquez le motif : il est conservé dans l'historique de la cellule.";
  return null;
}

export type ScheduleCommand = z.infer<typeof scheduleCommandSchema>;
