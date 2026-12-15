import { describe, expect, it } from "vitest";
import { decisionProblem, scheduleCommandSchema } from "../schedule-documents";

const field = "11111111-1111-4111-8111-111111111111";
const parse = (value: unknown) => scheduleCommandSchema.safeParse(value);

describe("commandes de revue d'échéancier", () => {
  it("n'accepte que CSV et XLSX au dépôt, jamais un PDF promis", () => {
    const base = { action: "ticket", liabilityId: field, byteSize: 100 };
    expect(parse({ ...base, fileName: "pret.csv" }).success).toBe(true);
    expect(parse({ ...base, fileName: "pret.XLSX" }).success).toBe(true);
    const pdf = parse({ ...base, fileName: "pret.pdf" });
    expect(pdf.success).toBe(false);
    expect(pdf.error?.issues[0]?.message).toContain("PDF restent à transcrire");
  });

  it("transporte les montants en texte décimal positif, sans nombre JSON ni notation exponentielle", () => {
    const decide = {
      action: "decide",
      fieldId: field,
      expectedRevision: 0,
      decision: "correct",
      reason: "Relecture",
    };
    expect(parse({ ...decide, value: "100.5" }).success).toBe(true);
    expect(parse({ ...decide, value: 100.5 }).success).toBe(false);
    expect(parse({ ...decide, value: "1e2" }).success).toBe(false);
    expect(parse({ ...decide, value: "-100" }).success).toBe(false);
  });

  it("exige la révision lue, refuse toute clé inconnue, dont une clé d'acteur", () => {
    const decide = { action: "decide", fieldId: field, decision: "review" };
    expect(parse(decide).success).toBe(false);
    expect(parse({ ...decide, expectedRevision: 0, actorUserId: field }).success).toBe(false);
  });

  it("dit ce qui manque à une décision : valeur d'une correction, motif d'une correction ou d'un rejet", () => {
    const command = (extra: Record<string, unknown>) =>
      scheduleCommandSchema.parse({
        action: "decide",
        fieldId: field,
        expectedRevision: 0,
        ...extra,
      });
    expect(decisionProblem(command({ decision: "correct", reason: "x" }))).toContain(
      "porte une valeur",
    );
    expect(decisionProblem(command({ decision: "correct", value: "1" }))).toContain("motif");
    expect(decisionProblem(command({ decision: "reject" }))).toContain("motif");
    expect(decisionProblem(command({ decision: "review", value: "1" }))).toContain(
      "Seule une correction",
    );
    expect(decisionProblem(command({ decision: "review" }))).toBeNull();
    expect(
      decisionProblem(
        command({ decision: "correct", date: "2027-01-05", reason: "Date de valeur" }),
      ),
    ).toBeNull();
  });
});
