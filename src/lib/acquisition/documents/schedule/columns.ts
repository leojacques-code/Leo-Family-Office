/**
 * ÉCHÉANCIER TABULAIRE — REGISTRE DES COLONNES
 *
 * Seules des ANCRES DE LIBELLÉ vivent ici : les libellés qu'un échéancier bancaire imprime en
 * tête de colonne, et le rôle qu'ils désignent. Aucun montant, aucun taux, aucune règle de
 * calcul. Une colonne dont l'en-tête n'est pas reconnu est CONSERVÉE comme case sans rôle :
 * elle reste visible dans la pièce et n'entre dans aucun contrôle.
 *
 * Un même libellé peut désigner deux rôles : « Échéance » est tantôt la date, tantôt le
 * montant prélevé. Le libellé propose des rôles possibles, le CONTENU de la colonne tranche
 * (des dates ou des montants). Si le contenu ne tranche pas, la colonne reste sans rôle.
 */

export const SCHEDULE_COLUMN_KEYS = [
  "paymentNumber",
  "dueDate",
  "openingBalance",
  "principal",
  "interest",
  "insurance",
  "fees",
  "total",
  "closingBalance",
  "currency",
] as const;
export type ScheduleColumnKey = (typeof SCHEDULE_COLUMN_KEYS)[number];

/** Nature attendue du contenu d'une colonne. */
export type ScheduleColumnKind = "DATE" | "MONEY" | "COUNT" | "TEXT";

export const COLUMN_KIND: Readonly<Record<ScheduleColumnKey, ScheduleColumnKind>> = {
  paymentNumber: "COUNT",
  dueDate: "DATE",
  openingBalance: "MONEY",
  principal: "MONEY",
  interest: "MONEY",
  insurance: "MONEY",
  fees: "MONEY",
  total: "MONEY",
  closingBalance: "MONEY",
  currency: "TEXT",
};

/** Libellés lisibles des rôles, pour l'interface. */
export const COLUMN_LABELS: Readonly<Record<ScheduleColumnKey, string>> = {
  paymentNumber: "Numéro d’échéance",
  dueDate: "Date d’échéance",
  openingBalance: "Capital restant dû avant",
  principal: "Capital amorti",
  interest: "Intérêts",
  insurance: "Assurance",
  fees: "Frais",
  total: "Total prélevé",
  closingBalance: "Capital restant dû après",
  currency: "Devise",
};

/** Forme de comparaison d'un en-tête : casse, accents, ponctuation et espaces neutralisés. */
export function foldHeader(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[’']/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Ancres : en-tête replié → rôles possibles. L'ordre des rôles ne départage rien : c'est le
 * contenu qui décide. Liste close, étendue par relecture, jamais par apprentissage.
 */
const ANCHORS: ReadonlyArray<readonly [string, readonly ScheduleColumnKey[]]> = [
  ["n", ["paymentNumber"]],
  ["no", ["paymentNumber"]],
  ["num", ["paymentNumber"]],
  ["numero", ["paymentNumber"]],
  ["rang", ["paymentNumber"]],
  ["n echeance", ["paymentNumber"]],
  ["numero d echeance", ["paymentNumber"]],
  ["date", ["dueDate"]],
  ["date d echeance", ["dueDate"]],
  ["date echeance", ["dueDate"]],
  ["date de prelevement", ["dueDate"]],
  ["date du prelevement", ["dueDate"]],
  ["echeance", ["dueDate", "total"]],
  ["ouverture", ["openingBalance"]],
  ["capital restant du avant", ["openingBalance"]],
  ["capital restant du debut", ["openingBalance"]],
  ["capital restant du debut de periode", ["openingBalance"]],
  ["crd avant", ["openingBalance"]],
  ["crd debut", ["openingBalance"]],
  ["solde initial", ["openingBalance"]],
  ["capital debut", ["openingBalance"]],
  ["principal", ["principal"]],
  ["capital", ["principal"]],
  ["capital amorti", ["principal"]],
  ["amortissement", ["principal"]],
  ["amortissement du capital", ["principal"]],
  ["part capital", ["principal"]],
  ["interet", ["interest"]],
  ["interets", ["interest"]],
  ["part interets", ["interest"]],
  ["assurance", ["insurance"]],
  ["assurances", ["insurance"]],
  ["assurance emprunteur", ["insurance"]],
  ["cotisation assurance", ["insurance"]],
  ["frais", ["fees"]],
  ["commission", ["fees"]],
  ["commissions", ["fees"]],
  ["accessoires", ["fees"]],
  ["total", ["total"]],
  ["total echeance", ["total"]],
  ["montant echeance", ["total"]],
  ["montant de l echeance", ["total"]],
  ["mensualite", ["total"]],
  ["montant preleve", ["total"]],
  ["cloture", ["closingBalance"]],
  ["capital restant du", ["closingBalance"]],
  ["capital restant du apres", ["closingBalance"]],
  ["capital restant du fin", ["closingBalance"]],
  ["crd", ["closingBalance"]],
  ["crd apres", ["closingBalance"]],
  ["solde final", ["closingBalance"]],
  ["devise", ["currency"]],
];

const ANCHOR_MAP = new Map(ANCHORS);

/** Rôles possibles d'un en-tête, ou liste vide s'il n'est pas reconnu. */
export function candidateRoles(header: string): readonly ScheduleColumnKey[] {
  return ANCHOR_MAP.get(foldHeader(header)) ?? [];
}

/** Lettre de colonne d'un tableur : 0 → A, 25 → Z, 26 → AA. */
export function columnLetter(index: number): string {
  let value = index + 1;
  let letters = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    value = Math.floor((value - 1) / 26);
  }
  return letters;
}
