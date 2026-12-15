import "server-only";

import type { PostgrestError, SupabaseClient } from "@supabase/supabase-js";

import { finiteNumber } from "@/lib/data/row-validation";
import { DOCUMENTS_BUCKET, IMPORT_STAGING_BUCKET } from "@/lib/data/supabase-client";

/**
 * TRANSPORT DOCUMENTAIRE COMMUN (liasse, échéancier)
 *
 * Extrait de `document-repository.ts` sans changement de comportement, pour que chaque famille
 * documentaire suive le MÊME chemin :
 *
 *   1. LE FICHIER NE TRAVERSE PAS LA ROUTE. Il va du navigateur au stockage privé ; la route
 *      ne reçoit qu'un billet, émis par le serveur, à chemin calculé en base.
 *   2. Le billet est CONSOMMÉ d'abord, à usage unique et sous verrou ; la taille annoncée et
 *      la taille réelle doivent coïncider.
 *   3. UN ÉCHEC DE NETTOYAGE EST DIT : un objet de staging qui résiste garde sa référence.
 *   4. ANALYSER ≠ ARCHIVER : un échec de conservation ne transforme jamais une lecture en
 *      échec.
 */

type Row = Record<string, unknown>;
const EXTRACTOR_DOMAIN = "DOCUMENT_EXTRACTION";
/** Durée de vie d'un billet. Assez longue pour un dépôt sur connexion médiocre. */
const UPLOAD_TICKET_TTL_MINUTES = 30;

function unwrap<T>(result: { data: T | null; error: PostgrestError | null }, context: string): T {
  if (result.error) throw new Error(`Supabase ${context} : ${result.error.message}`);
  if (result.data === null) throw new Error(`Supabase ${context} : aucune donnée`);
  return result.data;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function requireText(value: unknown, context: string): string {
  const read = text(value);
  if (read === null) throw new Error(`Colonne ${context} absente ou vide`);
  return read;
}

async function rpc(
  client: SupabaseClient,
  user: string,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const result = await client.rpc(name, { p_user_id: user, ...args });
  if (result.error) throw new Error(`Supabase ${name} : ${result.error.message}`);
  return result.data;
}

export interface StagingTicket {
  ticketId: string;
  bucket: string;
  storagePath: string;
  token: string;
  contentType: string;
  expiresAt: string;
}

export async function issueStagingTicket(
  client: SupabaseClient,
  user: string,
  input: { fileName: string; byteSize: number; contentType: string },
): Promise<StagingTicket> {
  const ticketId = requireText(
    await rpc(client, user, "lfo_issue_import_upload_ticket", {
      p_payload: {
        domain: EXTRACTOR_DOMAIN,
        file_name: input.fileName.slice(0, 240),
        content_type: input.contentType,
        byte_size: input.byteSize,
        ttl_minutes: UPLOAD_TICKET_TTL_MINUTES,
      },
    }),
    "import_upload_tickets.id",
  );

  const rows = unwrap(
    await client
      .from("import_upload_tickets")
      .select("storage_path, expires_at")
      .eq("user_id", user)
      .eq("id", ticketId),
    "import_upload_tickets",
  ) as Row[];
  const ticket = rows[0];
  if (!ticket) throw new Error("Billet d'upload introuvable après émission");
  const storagePath = requireText(ticket.storage_path, "storage_path");

  // La zone de STAGING, pas le coffre : le fichier n'a de raison d'exister au stockage que
  // le temps de l'analyse, et le coffre garde sa vocation d'archive.
  const signed = await client.storage
    .from(IMPORT_STAGING_BUCKET)
    .createSignedUploadUrl(storagePath);
  if (signed.error || !signed.data) {
    throw new Error(`Supabase URL de dépôt : ${signed.error?.message ?? "réponse vide"}`);
  }

  return {
    ticketId,
    bucket: IMPORT_STAGING_BUCKET,
    storagePath,
    token: signed.data.token,
    contentType: input.contentType,
    expiresAt: requireText(ticket.expires_at, "expires_at"),
  };
}

/**
 * Reprend l'objet de staging désigné par un billet. Le chemin vient de la BASE, jamais de la
 * requête ; le billet est consommé d'abord, sous verrou de ligne.
 */
export async function claimStagedFile(
  client: SupabaseClient,
  user: string,
  ticketId: string,
  maxBytes: number,
  defaultName: string,
): Promise<{ storagePath: string; fileName: string; bytes: Uint8Array }> {
  await rpc(client, user, "lfo_consume_import_upload_ticket", { p_ticket_id: ticketId });

  const rows = unwrap(
    await client
      .from("import_upload_tickets")
      .select("storage_path, file_name, byte_size")
      .eq("user_id", user)
      .eq("id", ticketId),
    "import_upload_tickets",
  ) as Row[];
  const ticket = rows[0];
  if (!ticket) throw new Error("Billet d'upload introuvable");

  const storagePath = requireText(ticket.storage_path, "storage_path");
  const downloaded = await client.storage.from(IMPORT_STAGING_BUCKET).download(storagePath);
  if (downloaded.error || !downloaded.data) {
    throw new Error(
      `Fichier de staging introuvable : le dépôt n'a peut-être pas abouti (${
        downloaded.error?.message ?? "réponse vide"
      }).`,
    );
  }
  const bytes = new Uint8Array(await downloaded.data.arrayBuffer());

  // La taille ANNONCÉE et la taille RÉELLE doivent coïncider : une déclaration n'est pas
  // une mesure, et c'est la seconde qui décide de ce qui est analysable.
  const declared = finiteNumber(ticket.byte_size, "import_upload_tickets.byte_size");
  if (bytes.byteLength !== declared) {
    throw new Error(
      `Le fichier déposé pèse ${bytes.byteLength} octets, ${declared} avaient été annoncés. Redéposez-le.`,
    );
  }
  if (bytes.byteLength > maxBytes) {
    throw new Error(`Fichier supérieur à ${Math.round(maxBytes / (1024 * 1024))} Mo.`);
  }

  return { storagePath, fileName: text(ticket.file_name) ?? defaultName, bytes };
}

/** Supprime un objet de staging, et DIT si elle a réussi. */
export async function dropStagedFile(
  client: SupabaseClient,
  user: string,
  runId: string,
  storagePath: string,
): Promise<boolean> {
  const removed = await client.storage.from(IMPORT_STAGING_BUCKET).remove([storagePath]);
  const success = !removed.error;
  await rpc(client, user, "lfo_record_document_staging_cleanup", {
    p_run_id: runId,
    p_removed: success,
  });
  return success;
}

/** Conserve la pièce au coffre privé et la rattache à sa lecture. Un échec rend `null`. */
export async function retainDocument(
  client: SupabaseClient,
  user: string,
  input: {
    runId: string;
    fileName: string;
    bytes: Uint8Array;
    fileHash: string;
    contentType: string;
    maxBytes: number;
  },
): Promise<string | null> {
  if (input.bytes.byteLength > input.maxBytes) return null;
  const storagePath = `${user}/documents/${input.fileHash}`;
  const uploaded = await client.storage
    .from(DOCUMENTS_BUCKET)
    .upload(storagePath, input.bytes, { contentType: input.contentType, upsert: true });
  if (uploaded.error) return null;

  const inserted = await client
    .from("documents")
    .upsert(
      {
        user_id: user,
        storage_path: storagePath,
        file_name: input.fileName,
        content_type: input.contentType,
        byte_size: input.bytes.byteLength,
      },
      { onConflict: "user_id,storage_path" },
    )
    .select("id");
  if (inserted.error) return null;
  const documentId = text((inserted.data as Row[] | null)?.[0]?.id);
  if (documentId === null) return null;

  await client
    .from("document_extraction_runs")
    .update({ document_id: documentId })
    .eq("id", input.runId)
    .eq("user_id", user);
  return documentId;
}
