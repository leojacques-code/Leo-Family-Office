/**
 * Smoke transactionnel de B19 (`20260925150000`) : lecture d'un échéancier et historique des
 * décisions par case. Toutes les écritures sont annulées.
 *
 * Ce que le smoke prouve :
 *
 *   * une lecture d'échéancier vise une DETTE du même propriétaire, jamais une société, et
 *     jamais les deux ; un tableau porte la nature `NOT_PDF` ;
 *   * une case tabulaire se localise par ligne et cellule ; une date vit dans les colonnes de
 *     date ; la localisation est immuable ;
 *   * les contrôles sont calculés en base ; une colonne absente les rend non calculables ;
 *   * une décision exige la révision qu'elle a lue (conflit `LF409` sinon), un motif pour
 *     corriger ou écarter, un montant en texte décimal, positif pour un échéancier ; elle
 *     laisse une trace immuable avant / après, acteur vérifié et rôle constaté ;
 *   * la validation refuse une case bloquée ; valider n'écrit AUCUNE ligne d'échéancier ;
 *   * le même fichier validé n'ouvre pas de seconde lecture silencieuse ;
 *   * supprimer une lecture non rattachée emporte ses décisions sans erreur en cascade ;
 *   * lecture seule et cloisonnement pour `authenticated`.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";

const { Client } = pg;
const connectionString = process.env.SUPABASE_DB_URL;
if (!connectionString) throw new Error("SUPABASE_DB_URL manquante");
const connectionUrl = new URL(connectionString);
const localHost = ["localhost", "127.0.0.1", "::1"].includes(connectionUrl.hostname);
const client = new Client({ connectionString, ssl: localHost ? false : true });

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function outcome(sql: string, params: unknown[]): Promise<string> {
  await client.query("savepoint smoke_guard");
  try {
    await client.query(sql, params);
    await client.query("rollback to savepoint smoke_guard");
    return "OK";
  } catch (error) {
    await client.query("rollback to savepoint smoke_guard");
    return (error as { code?: string }).code ?? "?";
  }
}
async function refuses(sql: string, params: unknown[], label: string, code: string) {
  const got = await outcome(sql, params);
  assert(got === code, `${label} : obtenu ${got}, attendu ${code}`);
}

let succeeded = false;
await client.connect();
try {
  await client.query("begin");
  await client.query("set local statement_timeout = '30s'");
  const owner = await client.query<{ id: string }>(
    "select id from auth.users order by created_at asc limit 1",
  );
  assert(owner.rows[0], "Aucun utilisateur disponible pour le smoke test");
  const userId = owner.rows[0].id;
  const otherUser = randomUUID();
  await client.query("insert into auth.users (id, email) values ($1, $2)", [
    otherUser,
    `smoke-schedule-${otherUser}@invalid`,
  ]);
  await client.query("set local role service_role");

  const save = "select public.lfo_save_debt_contract($1::uuid, $2::jsonb)::text as id";
  const contract = {
    liability_id: null,
    name: "Prêt échéancier",
    lender: "Banque",
    principal: 1200,
    initial_balance: 1200,
    balance_date: "2026-01-01",
    annual_rate: 0,
    payment_amount: 100,
    payment_count: 12,
    first_payment_date: "2026-01-05",
    maturity_date: null,
    amortisation_profile: "AMORTIZING",
    balloon_amount: null,
    payment_frequency: "MONTHLY",
    interest_convention: "PROPORTIONAL",
    rate_type: "FIXED",
    insurance_amount: null,
    recurring_fees: 0,
    payment_includes_insurance: false,
    insurance_mode: "NONE",
    insurance_policies: [],
    deferral: null,
    facility_id: null,
    notes: null,
    rate_schedule: [],
    payment_schedule: [],
    early_repayments: [],
    charges: [],
    provided_schedule: [],
  };
  const debtId = (await client.query<{ id: string }>(save, [userId, JSON.stringify(contract)]))
    .rows[0]!.id;

  const open = "select public.lfo_open_document_extraction($1::uuid, $2::jsonb)::text as id";
  const run = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      liability_id: debtId,
      document_family: "AMORTIZATION_SCHEDULE",
      extractor: "schedule-tabular",
      extractor_version: "1",
      schema_version: "schedule/2026-09-25",
      pdf_kind: "NOT_PDF",
      source_format: "CSV",
      file_name: "echeancier.csv",
      file_hash: "a".repeat(64),
      file_size_bytes: 400,
      content_type: "text/csv",
      status: "EXTRACTED",
      currency: "EUR",
      currency_source: "DECLARED",
      layout: { headerRowNumber: 1, columns: [] },
      coverage: { completeness: "PARTIAL", rowCount: 2 },
      issues: [],
      ...overrides,
    });

  // Cible : une dette du même propriétaire, jamais une société, jamais un tableau « PDF ».
  await refuses(
    open,
    [userId, run({ business_id: randomUUID() })],
    "Échéancier visant une société",
    "LF422",
  );
  await refuses(open, [userId, run({ liability_id: null })], "Échéancier sans dette", "LF422");
  await refuses(open, [otherUser, run()], "Échéancier sur la dette d'un autre", "LF404");
  await refuses(
    open,
    [userId, run({ actor_user_id: otherUser })],
    "Clé d'acteur acceptée",
    "LF422",
  );
  await refuses(open, [userId, run({ pdf_kind: "NATIVE_TEXT" })], "Tableau déclaré PDF", "23514");
  await refuses(
    open,
    [userId, run({ currency: "EUR", currency_source: null })],
    "Devise sans provenance",
    "23514",
  );
  const runId = (await client.query<{ id: string }>(open, [userId, run()])).rows[0]!.id;

  const append = "select public.lfo_append_document_extraction_fields($1::uuid, $2::jsonb)";
  const cell = (
    row: number,
    key: string,
    letter: string,
    raw: string | null,
    value: Record<string, unknown>,
  ) => ({
    row_number: row,
    box_code: `L${row}.${key}`,
    column_key: key,
    column_label: key,
    cell_ref: `${letter}${row}`,
    raw_value: raw,
    extraction_method: "TABULAR_CELL",
    confidence: "HIGH",
    validation_status: "EXTRACTED",
    ...value,
  });
  await refuses(
    append,
    [
      userId,
      JSON.stringify({
        run_id: runId,
        fields: [
          { box_code: "X", raw_value: "1", unit: "MONEY", extraction_method: "TABULAR_CELL" },
        ],
      }),
    ],
    "Case sans page ni ligne",
    "23514",
  );
  await refuses(
    append,
    [
      userId,
      JSON.stringify({
        run_id: runId,
        fields: [cell(2, "dueDate", "A", "2026-01-05", { unit: "DATE", normalized_value: "1" })],
      }),
    ],
    "Date portée par une valeur numérique",
    "23514",
  );
  await client.query(append, [
    userId,
    JSON.stringify({
      run_id: runId,
      fields: [
        cell(2, "dueDate", "A", "05/01/2026", { unit: "DATE", normalized_date: "2026-01-05" }),
        cell(2, "openingBalance", "B", "1200", { unit: "MONEY", normalized_value: "1200" }),
        cell(2, "principal", "C", "100", { unit: "MONEY", normalized_value: "100" }),
        cell(2, "closingBalance", "D", "1100", { unit: "MONEY", normalized_value: "1100" }),
        cell(2, "total", "E", "100", { unit: "MONEY", normalized_value: "100" }),
        cell(3, "dueDate", "A", "05/02/2026", { unit: "DATE", normalized_date: "2026-02-05" }),
        cell(3, "openingBalance", "B", "1100", { unit: "MONEY", normalized_value: "1100" }),
        cell(3, "principal", "C", "1OO", { unit: "MONEY", validation_status: "BLOCKED" }),
        cell(3, "closingBalance", "D", "1000", { unit: "MONEY", normalized_value: "1000" }),
      ],
    }),
  ]);
  const fieldId = async (box: string) =>
    (
      await client.query<{ id: string }>(
        "select id::text from public.document_extraction_fields where run_id = $1 and box_code = $2",
        [runId, box],
      )
    ).rows[0]!.id;

  // Contrôles calculés en base ; une colonne absente (assurance) les rend non calculables.
  await client.query("select public.lfo_evaluate_document_extraction_checks($1::uuid, $2::jsonb)", [
    userId,
    JSON.stringify({
      run_id: runId,
      checks: [
        {
          check_code: "L2.CONTINUITY",
          severity: "WARNING",
          tolerance: "0.01",
          left: ["L2.openingBalance"],
          right: ["L2.principal", "L2.closingBalance"],
        },
        {
          check_code: "L2.TOTAL",
          severity: "WARNING",
          tolerance: "0.01",
          left: ["L2.total"],
          right: ["L2.principal", "L2.interest", "L2.insurance", "L2.fees"],
        },
        {
          check_code: "L3.CHAIN",
          severity: "WARNING",
          tolerance: "0.01",
          left: ["L2.closingBalance"],
          right: ["L3.openingBalance"],
        },
        {
          check_code: "L3.CONTINUITY",
          severity: "WARNING",
          tolerance: "0.01",
          left: ["L3.openingBalance"],
          right: ["L3.principal", "L3.closingBalance"],
        },
      ],
    }),
  ]);
  const checkStatus = async (code: string) =>
    (
      await client.query<{ status: string }>(
        "select status from public.document_extraction_checks where run_id = $1 and check_code = $2",
        [runId, code],
      )
    ).rows[0]!.status;
  assert((await checkStatus("L2.CONTINUITY")) === "PASSED", "Continuité de la ligne 2 non passée");
  assert(
    (await checkStatus("L2.TOTAL")) === "NOT_COMPUTABLE",
    "Total calculé malgré des colonnes absentes",
  );
  assert((await checkStatus("L3.CHAIN")) === "PASSED", "Chaînage de la ligne 3 non passé");
  assert(
    (await checkStatus("L3.CONTINUITY")) === "NOT_COMPUTABLE",
    "Continuité calculée sur une case bloquée",
  );

  // Localisation immuable.
  await refuses(
    "update public.document_extraction_fields set row_number = 9 where run_id = $1 and box_code = 'L2.principal'",
    [runId],
    "Localisation réécrite",
    "P0001",
  );

  // Décisions : révision attendue, motif, texte décimal, date par date.
  const decide = "select public.lfo_correct_document_extraction_field($1::uuid, $2::jsonb)";
  const blocked = await fieldId("L3.principal");
  const decision = (payload: Record<string, unknown>) =>
    JSON.stringify({ field_id: blocked, ...payload });
  await refuses(
    decide,
    [userId, decision({ action: "correct", user_value: "100", reason: "Relecture" })],
    "Décision sans révision",
    "LF422",
  );
  await refuses(
    decide,
    [
      userId,
      decision({ action: "correct", user_value: 100, reason: "Relecture", expected_revision: 0 }),
    ],
    "Montant en nombre JSON",
    "LF422",
  );
  await refuses(
    decide,
    [
      userId,
      decision({ action: "correct", user_value: "1e2", reason: "Relecture", expected_revision: 0 }),
    ],
    "Notation exponentielle",
    "LF422",
  );
  await refuses(
    decide,
    [
      userId,
      decision({
        action: "correct",
        user_value: "-100",
        reason: "Relecture",
        expected_revision: 0,
      }),
    ],
    "Montant négatif d'échéancier",
    "LF422",
  );
  await refuses(
    decide,
    [userId, decision({ action: "correct", user_value: "100", expected_revision: 0 })],
    "Correction sans motif",
    "LF422",
  );
  await refuses(
    decide,
    [
      userId,
      decision({
        action: "correct",
        user_value: "100",
        reason: "x",
        expected_revision: 0,
        actor_user_id: otherUser,
      }),
    ],
    "Clé d'acteur",
    "LF422",
  );
  await refuses(
    decide,
    [
      otherUser,
      decision({ action: "correct", user_value: "100", reason: "x", expected_revision: 0 }),
    ],
    "Décision sur la case d'un autre",
    "LF404",
  );
  await client.query(decide, [
    userId,
    decision({
      action: "correct",
      user_value: "100",
      reason: "Lettre O lue au lieu de zéro",
      expected_revision: 0,
    }),
  ]);
  await refuses(
    decide,
    [userId, decision({ action: "review", expected_revision: 0 })],
    "Décision sur une révision périmée",
    "LF409",
  );
  assert(
    (await checkStatus("L3.CONTINUITY")) === "PASSED",
    "Contrôle non ré-évalué après correction",
  );

  const dateField = await fieldId("L3.dueDate");
  await refuses(
    decide,
    [
      userId,
      JSON.stringify({
        field_id: dateField,
        action: "correct",
        user_value: "5",
        reason: "x",
        expected_revision: 0,
      }),
    ],
    "Date corrigée par un nombre",
    "LF422",
  );
  await refuses(
    decide,
    [
      userId,
      JSON.stringify({
        field_id: dateField,
        action: "correct",
        user_date: "2026-02-30",
        reason: "x",
        expected_revision: 0,
      }),
    ],
    "Date inexistante",
    "LF422",
  );
  await client.query(decide, [
    userId,
    JSON.stringify({
      field_id: dateField,
      action: "correct",
      user_date: "2026-02-06",
      reason: "Date de valeur",
      expected_revision: 0,
    }),
  ]);
  await client.query(decide, [
    userId,
    JSON.stringify({ field_id: dateField, action: "review", expected_revision: 1 }),
  ]);

  const history = (
    await client.query<{
      decision_no: number;
      action: string;
      before: string;
      after: string;
      actor: string;
      role: string;
    }>(
      `select decision_no, action, before_state ->> 'user_date' as before, after_state ->> 'user_date' as after,
              actor_user_id::text as actor, db_role as role
         from public.document_field_decisions where field_id = $1 order by decision_no`,
      [dateField],
    )
  ).rows;
  assert(
    history.length === 2 &&
      history[0]!.action === "CORRECT" &&
      history[0]!.after === "2026-02-06" &&
      history[1]!.action === "REVIEW" &&
      history[1]!.before === "2026-02-06" &&
      history[1]!.after === null &&
      history[0]!.actor === userId &&
      history[0]!.role === "service_role",
    `Historique inattendu : ${JSON.stringify(history)}`,
  );
  await refuses(
    "update public.document_field_decisions set reason = 'x' where field_id = $1",
    [dateField],
    "Décision réécrite",
    "LF422",
  );
  await refuses(
    "delete from public.document_field_decisions where field_id = $1",
    [dateField],
    "Décision effacée",
    "LF422",
  );

  // Validation : aucune écriture d'échéancier.
  const schedules = async () =>
    (
      await client.query<{ n: string }>(
        "select count(*)::text as n from public.loan_schedules where liability_id = $1",
        [debtId],
      )
    ).rows[0]!.n;
  const schedulesBefore = await schedules();
  await client.query("select public.lfo_validate_document_extraction($1::uuid, $2::uuid)", [
    userId,
    runId,
  ]);
  assert(schedulesBefore === (await schedules()), "Valider une lecture a écrit un échéancier");
  await refuses(open, [userId, run()], "Seconde lecture du même fichier validé", "LF409");

  // Une case bloquée empêche la validation d'une autre lecture.
  const secondRun = (
    await client.query<{ id: string }>(open, [userId, run({ file_hash: "b".repeat(64) })])
  ).rows[0]!.id;
  await client.query(append, [
    userId,
    JSON.stringify({
      run_id: secondRun,
      fields: [cell(2, "principal", "C", "abc", { unit: "MONEY", validation_status: "BLOCKED" })],
    }),
  ]);
  await refuses(
    "select public.lfo_validate_document_extraction($1::uuid, $2::uuid)",
    [userId, secondRun],
    "Validation avec une case bloquée",
    "P0001",
  );
  const secondField = (
    await client.query<{ id: string }>(
      "select id::text from public.document_extraction_fields where run_id = $1",
      [secondRun],
    )
  ).rows[0]!.id;
  await client.query(decide, [
    userId,
    JSON.stringify({
      field_id: secondField,
      action: "reject",
      reason: "Illisible",
      expected_revision: 0,
    }),
  ]);

  // Lecture seule et cloisonnement.
  const actAs = async (subject: string) => {
    await client.query("reset role");
    await client.query(
      "select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true)",
      [subject, JSON.stringify({ sub: subject, role: "authenticated" })],
    );
    await client.query("set local role authenticated");
  };
  const decisionsOf = async (run: string) =>
    (
      await client.query<{ n: string }>(
        "select count(*)::text as n from public.document_field_decisions where run_id = $1",
        [run],
      )
    ).rows[0]!.n;
  await actAs(userId);
  assert((await decisionsOf(runId)) === "3", "Le propriétaire ne lit pas ses décisions");
  await refuses(
    "insert into public.document_field_decisions (user_id, run_id, field_id, decision_no, action, before_state, after_state, actor_user_id) values ($1, $2, $3, 9, 'REVIEW', '{}', '{}', $1)",
    [userId, runId, dateField],
    "Écriture directe d'une décision",
    "42501",
  );
  await actAs(otherUser);
  assert((await decisionsOf(runId)) === "0", "Décisions d'un autre propriétaire visibles");

  // Supprimer une lecture non rattachée emporte ses cases et ses décisions, sans erreur.
  await client.query("reset role");
  await client.query("delete from public.document_extraction_runs where id = $1", [secondRun]);
  assert(
    (await decisionsOf(secondRun)) === "0",
    "Décisions orphelines après suppression de la lecture",
  );
  succeeded = true;
} finally {
  await client.query("rollback").catch(() => undefined);
  await client.end();
}
if (succeeded)
  console.log(
    "Smoke échéancier documentaire : cible dette exclusive, tableau NOT_PDF, localisation tabulaire immuable, date séparée des montants, contrôles calculés en base et non calculables sur colonne absente, décisions sous révision attendue avec motif et texte décimal, conflit LF409, historique immuable avant / après avec acteur vérifié et rôle constaté, validation sans écriture d'échéancier, doublon de fichier refusé, cascade propre, lecture seule et cloisonnement (transaction annulée).",
  );
