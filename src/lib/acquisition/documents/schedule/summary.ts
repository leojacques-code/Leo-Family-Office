import type { ScheduleColumnKey } from "./columns";

/**
 * Synthèse d'un échéancier LU, strictement bornée à ses cellules retenues.
 *
 * Ce n'est pas un calcul de prêt : c'est l'addition, colonne par colonne, de ce que la pièce
 * imprime (ou de ce que l'utilisateur a corrigé). Trois garde-fous :
 *
 *   * une colonne ABSENTE rend un total `null`, jamais zéro ;
 *   * une cellule vide, bloquée ou écartée n'est pas comptée, et elle est DÉCOMPTÉE : un total
 *     qui ignore trois cellules le dit ;
 *   * la synthèse ne prétend pas au coût total du prêt : c'est celui de l'extrait.
 */
export interface ScheduleCellForSummary {
  rowNumber: number;
  columnKey: ScheduleColumnKey | null;
  status: string;
  effectiveValue: number | null;
}

export interface ScheduleColumnTotal {
  total: number | null;
  counted: number;
  /** Cellules présentes mais non comptées (vides, bloquées, écartées). */
  missing: number;
}

export const SUMMED_COLUMNS = ["principal", "interest", "insurance", "fees", "total"] as const;
export type SummedColumn = (typeof SUMMED_COLUMNS)[number];

export function summarizeScheduleCells(
  cells: readonly ScheduleCellForSummary[],
): Record<SummedColumn, ScheduleColumnTotal> {
  const result = {} as Record<SummedColumn, ScheduleColumnTotal>;
  for (const key of SUMMED_COLUMNS) {
    const column = cells.filter((cell) => cell.columnKey === key);
    if (column.length === 0) {
      result[key] = { total: null, counted: 0, missing: 0 };
      continue;
    }
    let cents = 0;
    let counted = 0;
    let missing = 0;
    for (const cell of column) {
      if (cell.status === "REJECTED" || cell.status === "BLOCKED" || cell.effectiveValue === null) {
        missing += 1;
        continue;
      }
      cents += Math.round(cell.effectiveValue * 100);
      counted += 1;
    }
    result[key] = { total: counted > 0 ? cents / 100 : null, counted, missing };
  }
  return result;
}
