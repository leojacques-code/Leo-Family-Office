-- B19 : revue des candidats documentaires, échéancier de prêt (CSV, XLSX) et historique des
-- décisions par case. Migration ADDITIVE : `20260831154500_document_intelligence_foundation`
-- n'est pas réécrite ; ses RPC sont remplacées ici depuis LEUR DERNIÈRE VERSION (toutes
-- uniques dans la fondation, vérifié le 25 septembre 2026).
--
--     DOCUMENT ≠ LECTURE ≠ FAIT CANONIQUE        DÉCISION ≠ CONSENTEMENT
--     ÉTAT ATTENDU ≠ ÉTAT COURANT                 COLONNE ABSENTE ≠ COLONNE À ZÉRO
--
-- Six incompatibilités du modèle de la liasse avec un échéancier, résolues sans second modèle
-- (cahier des charges B19, §2) :
--
--   1. une lecture visait obligatoirement une SOCIÉTÉ : un échéancier vise une DETTE. La
--      société devient facultative, la dette s'ajoute, et une contrainte fixe la cible par
--      famille (liasse et comptes : société ; échéancier : dette ; jamais les deux) ;
--   2. la nature de PDF était obligatoire : `source_format` (PDF, CSV, XLSX) s'ajoute et un
--      tableau porte la nature `NOT_PDF` ;
--   3. la page était obligatoire : une case porte une page OU une ligne source ;
--   4. aucune localisation tabulaire : feuille, ligne, colonne reconnue, en-tête imprimé,
--      cellule ;
--   5. l'unité `EUR` confondait unité et devise, et aucune date n'était une valeur : unités
--      `MONEY` (devise portée par la lecture) et `DATE`, `normalized_date`, `user_date` ;
--   6. une correction s'écrasait sur place, sans auteur ni état attendu : journal immuable
--      `document_field_decisions` et révision attendue par case, pour TOUTES les familles,
--      liasse comprise.
--
-- Aucune ligne de `loan_schedules` ni d'aucune table canonique n'est écrite par cette
-- migration ni par ses RPC : rattacher une lecture validée à un prêt est B20.

-- ---------------------------------------------------------------------------
-- 1. Lectures : cible, format, devise, gabarit
-- ---------------------------------------------------------------------------
alter table public.document_extraction_runs alter column business_id drop not null;
alter table public.document_extraction_runs
  add column if not exists liability_id uuid,
  add column if not exists source_format text not null default 'PDF',
  -- Devise des montants d'un tableau. `null` = ni lue ni déclarée : les montants se lisent,
  -- ils ne s'additionnent pas.
  add column if not exists currency char(3),
  add column if not exists currency_source text,
  -- Gabarit du tableau tel que lu : feuille, ligne d'en-tête, colonnes (en-tête imprimé et
  -- rôle reconnu), préambule et lignes de synthèse. C'est lui qui permet de MONTRER la pièce.
  add column if not exists layout jsonb,
  -- Couverture : période, nombre d'échéances, complétude (COMPLETE, PARTIAL, UNKNOWN) et ses
  -- raisons. DÉRIVÉE de la lecture ; un extrait se dit extrait.
  add column if not exists coverage jsonb;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_runs_liability_fk') then
    alter table public.document_extraction_runs add constraint document_extraction_runs_liability_fk
      foreign key (liability_id, user_id)
      references public.liabilities(id, user_id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_runs_subject_ck') then
    alter table public.document_extraction_runs add constraint document_extraction_runs_subject_ck
      check (
        case
          when document_family = 'AMORTIZATION_SCHEDULE'
            then liability_id is not null and business_id is null
          else business_id is not null and liability_id is null
        end
      );
  end if;
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_runs_source_format_ck') then
    alter table public.document_extraction_runs add constraint document_extraction_runs_source_format_ck
      check (source_format in ('PDF', 'CSV', 'XLSX'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_runs_currency_ck') then
    alter table public.document_extraction_runs add constraint document_extraction_runs_currency_ck
      check (
        (currency is null or currency ~ '^[A-Z]{3}$')
        and (currency_source is null or currency_source in ('FILE', 'DECLARED'))
        and ((currency is null) = (currency_source is null))
      );
  end if;
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_runs_layout_ck') then
    alter table public.document_extraction_runs add constraint document_extraction_runs_layout_ck
      check (
        (layout is null or jsonb_typeof(layout) = 'object')
        and (coverage is null or jsonb_typeof(coverage) = 'object')
      );
  end if;
end $$;

-- Nature de PDF : définition en vigueur relue en base (`pdf_kind in ('NATIVE_TEXT',
-- 'IMAGE_ONLY', 'MIXED', 'UNREADABLE')`), successeur nommé `_v2_ck`. Un tableau porte
-- `NOT_PDF`, un PDF l'une des quatre natures observées, jamais l'inverse.
alter table public.document_extraction_runs drop constraint if exists document_extraction_runs_pdf_kind_ck;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_runs_pdf_kind_v2_ck') then
    alter table public.document_extraction_runs add constraint document_extraction_runs_pdf_kind_v2_ck
      check (
        pdf_kind in ('NATIVE_TEXT', 'IMAGE_ONLY', 'MIXED', 'UNREADABLE', 'NOT_PDF')
        and ((source_format = 'PDF') = (pdf_kind <> 'NOT_PDF'))
      );
  end if;
end $$;

create index if not exists document_extraction_runs_liability_idx
  on public.document_extraction_runs(liability_id, user_id, extracted_at desc)
  where liability_id is not null;

comment on column public.document_extraction_runs.liability_id is
  'Dette visée par un échéancier. Une lecture vise une société OU une dette, selon sa famille, jamais les deux.';
comment on column public.document_extraction_runs.coverage is
  'Couverture dérivée de la lecture : période, échéances, complétude et raisons. Un extrait partiel n''est jamais présenté comme complet.';

-- ---------------------------------------------------------------------------
-- 2. Cases : localisation tabulaire, dates, révision
-- ---------------------------------------------------------------------------
alter table public.document_extraction_fields alter column page_number drop not null;
alter table public.document_extraction_fields
  add column if not exists sheet_name text,
  add column if not exists row_number integer,
  add column if not exists column_key text,
  add column if not exists column_label text,
  add column if not exists cell_ref text,
  add column if not exists normalized_date date,
  add column if not exists user_date date,
  -- Rang de la dernière décision humaine sur cette case. Une décision transmet le rang qu'elle
  -- a lu ; un rang périmé échoue en conflit au lieu d'écraser la décision prise ailleurs.
  add column if not exists decision_revision integer not null default 0;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_fields_location_ck') then
    alter table public.document_extraction_fields add constraint document_extraction_fields_location_ck
      check (
        (page_number is not null or row_number is not null)
        and (row_number is null or row_number > 0)
        and (cell_ref is null or cell_ref ~ '^[A-Z]{1,3}[0-9]{1,7}$')
      );
  end if;
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_fields_revision_ck') then
    alter table public.document_extraction_fields add constraint document_extraction_fields_revision_ck
      check (decision_revision >= 0);
  end if;
  -- Une date vit dans les colonnes de date, un nombre dans les colonnes numériques.
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_fields_date_shape_ck') then
    alter table public.document_extraction_fields add constraint document_extraction_fields_date_shape_ck
      check (
        case
          when unit = 'DATE' then normalized_value is null and user_value is null
          else normalized_date is null and user_date is null
        end
      );
  end if;
  -- Une date comprise sans texte lu qui l'explique sortirait de nulle part.
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_fields_date_raw_ck') then
    alter table public.document_extraction_fields add constraint document_extraction_fields_date_raw_ck
      check (extraction_method = 'USER_INPUT' or normalized_date is null or raw_value is not null);
  end if;
end $$;

-- Successeurs des contraintes d'unité, de méthode et de forme de correction (définitions en
-- vigueur relues dans la fondation, noms `_v2_ck` libres).
alter table public.document_extraction_fields drop constraint if exists document_extraction_fields_unit_ck;
alter table public.document_extraction_fields drop constraint if exists document_extraction_fields_method_ck;
alter table public.document_extraction_fields drop constraint if exists document_extraction_fields_corrected_shape_ck;
alter table public.document_extraction_fields drop constraint if exists document_extraction_fields_user_value_shape_ck;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_fields_unit_v2_ck') then
    alter table public.document_extraction_fields add constraint document_extraction_fields_unit_v2_ck
      check (unit in ('EUR', 'PCT', 'COUNT', 'DAYS', 'TEXT', 'MONEY', 'DATE'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_fields_method_v2_ck') then
    alter table public.document_extraction_fields add constraint document_extraction_fields_method_v2_ck
      check (extraction_method in ('NATIVE_TEXT_LAYOUT', 'NATIVE_TEXT_LABEL', 'OCR', 'USER_INPUT', 'TABULAR_CELL'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_fields_corrected_shape_v2_ck') then
    alter table public.document_extraction_fields add constraint document_extraction_fields_corrected_shape_v2_ck
      check (
        case
          when validation_status = 'CORRECTED'
            then (user_value is not null or user_date is not null) and user_corrected_at is not null
          else true
        end
      );
  end if;
  if not exists (select 1 from pg_constraint where conname = 'document_extraction_fields_user_value_shape_v2_ck') then
    alter table public.document_extraction_fields add constraint document_extraction_fields_user_value_shape_v2_ck
      check ((user_value is null and user_date is null) or validation_status = 'CORRECTED');
  end if;
end $$;

create index if not exists document_extraction_fields_row_idx
  on public.document_extraction_fields(run_id, user_id, row_number)
  where row_number is not null;

comment on column public.document_extraction_fields.box_code is
  'Clé de la case. Liasse : code tel qu''IMPRIMÉ. Tableau : `L{ligne}.{rôle}` ou `L{ligne}.{lettre}`, dérivée de la position LUE et de l''en-tête reconnu. Jamais inventée.';

-- Gel : la localisation tabulaire est une observation, comme la page et la valeur brute.
-- Remplacement de la DERNIÈRE version (fondation), comparaisons rendues sûres face à `null`.
create or replace function public.document_extraction_field_frozen()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_status text;
begin
  select status into v_status
    from public.document_extraction_runs
   where id = coalesce(new.run_id, old.run_id) and user_id = coalesce(new.user_id, old.user_id);

  if tg_op = 'DELETE' then
    -- Une lecture qui a produit un fait ne perd pas ses cases : le fait deviendrait
    -- inexplicable.
    if v_status is null then
      return old;
    end if;
    if v_status = 'LINKED' then
      raise exception
        'Case d''une lecture rattachée à un fait canonique : la provenance ne se supprime pas';
    end if;
    return old;
  end if;

  if new.page_number is distinct from old.page_number
     or new.box_code <> old.box_code
     or coalesce(new.form_code, '') <> coalesce(old.form_code, '')
     or new.occurrence <> old.occurrence
     or coalesce(new.raw_value, '') <> coalesce(old.raw_value, '')
     or new.extraction_method <> old.extraction_method
     or coalesce(new.bbox_x, -1) <> coalesce(old.bbox_x, -1)
     or coalesce(new.bbox_y, -1) <> coalesce(old.bbox_y, -1)
     or coalesce(new.bbox_width, -1) <> coalesce(old.bbox_width, -1)
     or coalesce(new.bbox_height, -1) <> coalesce(old.bbox_height, -1)
     or new.sheet_name is distinct from old.sheet_name
     or new.row_number is distinct from old.row_number
     or new.column_key is distinct from old.column_key
     or new.column_label is distinct from old.column_label
     or new.cell_ref is distinct from old.cell_ref
     or new.normalized_value is distinct from old.normalized_value
     or new.normalized_date is distinct from old.normalized_date
     or new.unit <> old.unit then
    raise exception
      'Ce que le document imprimait est immuable : corrigez la valeur retenue, pas la lecture source';
  end if;

  if v_status = 'LINKED' then
    raise exception
      'Lecture rattachée à un fait canonique : elle est gelée, sans quoi le fait écrit deviendrait inexplicable';
  end if;

  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. Historique des décisions par case (toutes familles)
-- ---------------------------------------------------------------------------
create table if not exists public.document_field_decisions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete restrict,
  run_id uuid not null,
  field_id uuid not null,
  -- Rang de la décision sur la case, à partir de 1 : l'ordre total, indépendant de l'horloge.
  decision_no integer not null,
  action text not null,
  -- Avant et après : statut, valeur retenue (texte décimal) ou date retenue, motif.
  before_state jsonb not null,
  after_state jsonb not null,
  reason text,
  -- Identité établie CÔTÉ SERVEUR, égale au propriétaire tant qu'aucune délégation n'existe.
  actor_user_id uuid not null references auth.users(id) on delete restrict,
  -- Rôle PostgreSQL constaté, distinct de l'acteur.
  db_role text not null default current_user,
  decided_at timestamptz not null default now(),
  constraint document_field_decisions_run_fk foreign key (run_id, user_id)
    references public.document_extraction_runs(id, user_id) on delete cascade,
  constraint document_field_decisions_field_fk foreign key (field_id, user_id)
    references public.document_extraction_fields(id, user_id) on delete cascade,
  constraint document_field_decisions_owner_actor_ck check (actor_user_id = user_id),
  constraint document_field_decisions_action_ck check (action in ('REVIEW', 'CORRECT', 'REJECT')),
  constraint document_field_decisions_number_ck check (decision_no >= 1),
  constraint document_field_decisions_state_ck check (
    jsonb_typeof(before_state) = 'object' and jsonb_typeof(after_state) = 'object'
  ),
  constraint document_field_decisions_reason_ck check (reason is null or char_length(reason) <= 500)
);
create unique index if not exists document_field_decisions_number_uidx
  on public.document_field_decisions(field_id, decision_no);
create index if not exists document_field_decisions_run_idx
  on public.document_field_decisions(run_id, user_id, decided_at desc);
create index if not exists document_field_decisions_field_owner_idx
  on public.document_field_decisions(field_id, user_id);
create index if not exists document_field_decisions_actor_idx
  on public.document_field_decisions(actor_user_id);

-- Immuable. La suppression n'est admise que PAR CASCADE, quand la lecture elle-même
-- disparaît (lecture non rattachée d'une dette ou d'une société supprimée) : la lecture
-- n'existant plus, la décision n'a plus d'objet. Une suppression directe, lecture présente,
-- est refusée. Une lecture RATTACHÉE ne perd jamais ses cases (trigger de gel).
create or replace function public.document_field_decision_immutable()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'Une décision documentaire est immuable : une nouvelle décision s''ajoute'
      using errcode = 'LF422';
  end if;
  if exists (
    select 1 from public.document_extraction_runs
     where id = old.run_id and user_id = old.user_id
  ) then
    raise exception 'Une décision documentaire ne s''efface pas tant que sa lecture existe'
      using errcode = 'LF422';
  end if;
  return old;
end;
$$;

drop trigger if exists document_field_decisions_immutable on public.document_field_decisions;
create trigger document_field_decisions_immutable
  before update or delete on public.document_field_decisions
  for each row execute function public.document_field_decision_immutable();

alter table public.document_field_decisions enable row level security;
drop policy if exists owner_all on public.document_field_decisions;
create policy owner_all on public.document_field_decisions
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
revoke all on table public.document_field_decisions from anon, authenticated;
grant select on table public.document_field_decisions to authenticated;

comment on table public.document_field_decisions is
  'Historique immuable des décisions humaines sur une case lue : auteur vérifié, date, avant, après, motif. Aucune décision n''écrase silencieusement la précédente.';

-- ---------------------------------------------------------------------------
-- 4. RPC
-- ---------------------------------------------------------------------------

-- Ouvre une lecture. Chemin société (liasse) : repris À L'IDENTIQUE de la fondation. Chemin
-- dette (échéancier) : ajouté.
create or replace function public.lfo_open_document_extraction(
  p_user_id uuid,
  p_payload jsonb
) returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_id uuid := gen_random_uuid();
  v_family text := coalesce(nullif(p_payload ->> 'document_family', ''), 'TAX_RETURN');
  v_business_id uuid;
  v_liability_id uuid;
  v_hash text := nullif(p_payload ->> 'file_hash', '');
  v_status text := coalesce(nullif(p_payload ->> 'status', ''), 'EXTRACTED');
  v_previous uuid;
  v_archived boolean;
  v_key text;
begin
  -- Aucune clé d'acteur : l'acteur est `p_user_id`, établi par le serveur.
  for v_key in select jsonb_object_keys(p_payload) loop
    if v_key in ('user_id', 'actor_user_id', 'actor', 'owner_id') then
      raise exception 'Clé refusée : %', v_key using errcode = 'LF422';
    end if;
  end loop;

  if v_family = 'AMORTIZATION_SCHEDULE' then
    if p_payload ? 'business_id' and nullif(p_payload ->> 'business_id', '') is not null then
      raise exception 'Un échéancier vise une dette, pas une société' using errcode = 'LF422';
    end if;
    begin
      v_liability_id := nullif(p_payload ->> 'liability_id', '')::uuid;
    exception when invalid_text_representation then
      raise exception 'Identifiant de dette invalide' using errcode = 'LF422';
    end;
    if v_liability_id is null then
      raise exception 'Échéancier sans dette cible : rien ne serait rattachable' using errcode = 'LF422';
    end if;
    select archived into v_archived
      from public.liabilities
     where id = v_liability_id and user_id = p_user_id
     for update;
    if not found then
      raise exception 'Dette introuvable : aucune lecture ouverte' using errcode = 'LF404';
    end if;
    if v_archived then
      raise exception 'Dette archivée : aucune lecture ouverte' using errcode = 'LF422';
    end if;
    if v_hash is not null then
      -- Même fichier déjà validé ou rattaché pour cette dette : pas de seconde lecture
      -- silencieuse. La lecture existante reste consultable.
      if exists (
        select 1 from public.document_extraction_runs
         where user_id = p_user_id and liability_id = v_liability_id
           and file_hash = v_hash and status in ('VALIDATED', 'LINKED')
      ) then
        raise exception 'Ce fichier a déjà été lu et validé pour cette dette : sa lecture existante reste consultable'
          using errcode = 'LF409';
      end if;
      select id into v_previous
        from public.document_extraction_runs
       where user_id = p_user_id and liability_id = v_liability_id
         and file_hash = v_hash
         and status in ('EXTRACTED', 'REVIEWED', 'OCR_REQUIRED', 'FAILED')
       order by extracted_at desc
       limit 1;
    end if;
  else
    v_business_id := (p_payload ->> 'business_id')::uuid;
    if v_business_id is null then
      raise exception 'Lecture documentaire sans société cible : rien ne serait rattachable';
    end if;

    perform 1 from public.businesses
     where id = v_business_id and user_id = p_user_id
     for update;
    if not found then
      raise exception 'Société introuvable : aucune lecture ouverte';
    end if;

    if v_hash is not null then
      if exists (
        select 1 from public.document_extraction_runs
         where user_id = p_user_id and business_id = v_business_id
           and file_hash = v_hash and status = 'LINKED'
      ) then
        raise exception
          'Ce document a déjà produit un fait canonique pour cette société : le réimporter le compterait deux fois';
      end if;

      -- Lecture ouverte du même contenu : elle est REMPLACÉE, et l'ancienne reste lisible.
      select id into v_previous
        from public.document_extraction_runs
       where user_id = p_user_id and business_id = v_business_id
         and file_hash = v_hash
         and status in ('EXTRACTED', 'REVIEWED', 'VALIDATED', 'OCR_REQUIRED', 'FAILED')
       order by extracted_at desc
       limit 1;
    end if;
  end if;

  insert into public.document_extraction_runs (
    id, user_id, business_id, liability_id, document_family, detected_kind, detected_variant,
    detection_basis, extractor, extractor_version, schema_version, pdf_kind, source_format,
    page_count, text_char_count, file_name, file_hash, file_size_bytes, content_type,
    staging_storage_path, siren, fiscal_year_start, fiscal_year_end, status,
    supersedes_run_id, issues, error, currency, currency_source, layout, coverage
  ) values (
    v_id, p_user_id, v_business_id, v_liability_id, v_family,
    nullif(p_payload ->> 'detected_kind', ''),
    nullif(p_payload ->> 'detected_variant', ''),
    coalesce(p_payload -> 'detection_basis', '[]'::jsonb),
    coalesce(nullif(p_payload ->> 'extractor', ''), 'unknown'),
    coalesce(nullif(p_payload ->> 'extractor_version', ''), '0'),
    coalesce(nullif(p_payload ->> 'schema_version', ''), 'unknown'),
    coalesce(nullif(p_payload ->> 'pdf_kind', ''), 'UNREADABLE'),
    coalesce(nullif(p_payload ->> 'source_format', ''), 'PDF'),
    nullif(p_payload ->> 'page_count', '')::integer,
    nullif(p_payload ->> 'text_char_count', '')::integer,
    nullif(p_payload ->> 'file_name', ''),
    v_hash,
    nullif(p_payload ->> 'file_size_bytes', '')::bigint,
    nullif(p_payload ->> 'content_type', ''),
    nullif(p_payload ->> 'staging_storage_path', ''),
    nullif(p_payload ->> 'siren', ''),
    nullif(p_payload ->> 'fiscal_year_start', '')::date,
    nullif(p_payload ->> 'fiscal_year_end', '')::date,
    v_status,
    v_previous,
    coalesce(p_payload -> 'issues', '[]'::jsonb),
    nullif(p_payload ->> 'error', ''),
    nullif(p_payload ->> 'currency', ''),
    nullif(p_payload ->> 'currency_source', ''),
    case when jsonb_typeof(p_payload -> 'layout') = 'object' then p_payload -> 'layout' end,
    case when jsonb_typeof(p_payload -> 'coverage') = 'object' then p_payload -> 'coverage' end
  );

  return v_id;
end;
$$;

-- Reçoit un lot de cases. Reprise de la fondation, étendue à la localisation tabulaire et aux
-- dates ; une case sans page porte une ligne source (contrainte).
create or replace function public.lfo_append_document_extraction_fields(
  p_user_id uuid,
  p_payload jsonb
) returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_run_id uuid := (p_payload ->> 'run_id')::uuid;
  v_status text;
  v_row jsonb;
  v_count integer := 0;
begin
  select status into v_status
    from public.document_extraction_runs
   where id = v_run_id and user_id = p_user_id
   for update;

  if v_status is null then
    raise exception 'Lecture documentaire introuvable';
  end if;
  -- Ajouter des cases à une lecture validée ou rattachée changerait ce que l'utilisateur a
  -- accepté, après qu'il l'a accepté.
  if v_status not in ('EXTRACTED', 'REVIEWED') then
    raise exception 'Lecture au statut % : elle ne reçoit plus de cases', v_status;
  end if;

  for v_row in select * from jsonb_array_elements(coalesce(p_payload -> 'fields', '[]'::jsonb))
  loop
    insert into public.document_extraction_fields (
      user_id, run_id, page_number, form_code, form_part, box_code, occurrence, label,
      bbox_x, bbox_y, bbox_width, bbox_height, raw_value, normalized_value, unit,
      extraction_method, confidence, confidence_score, validation_status, issues,
      sheet_name, row_number, column_key, column_label, cell_ref, normalized_date
    ) values (
      p_user_id, v_run_id,
      nullif(v_row ->> 'page_number', '')::integer,
      nullif(v_row ->> 'form_code', ''),
      nullif(v_row ->> 'form_part', ''),
      v_row ->> 'box_code',
      coalesce(nullif(v_row ->> 'occurrence', '')::integer, 0),
      nullif(v_row ->> 'label', ''),
      nullif(v_row ->> 'bbox_x', '')::numeric,
      nullif(v_row ->> 'bbox_y', '')::numeric,
      nullif(v_row ->> 'bbox_width', '')::numeric,
      nullif(v_row ->> 'bbox_height', '')::numeric,
      nullif(v_row ->> 'raw_value', ''),
      nullif(v_row ->> 'normalized_value', '')::numeric,
      coalesce(nullif(v_row ->> 'unit', ''), 'EUR'),
      coalesce(nullif(v_row ->> 'extraction_method', ''), 'NATIVE_TEXT_LAYOUT'),
      coalesce(nullif(v_row ->> 'confidence', ''), 'MEDIUM'),
      nullif(v_row ->> 'confidence_score', '')::numeric,
      coalesce(nullif(v_row ->> 'validation_status', ''), 'EXTRACTED'),
      coalesce(v_row -> 'issues', '[]'::jsonb),
      nullif(v_row ->> 'sheet_name', ''),
      nullif(v_row ->> 'row_number', '')::integer,
      nullif(v_row ->> 'column_key', ''),
      nullif(v_row ->> 'column_label', ''),
      nullif(v_row ->> 'cell_ref', ''),
      nullif(v_row ->> 'normalized_date', '')::date
    );
    v_count := v_count + 1;
  end loop;

  return v_count;
end;
$$;

-- Décide d'une case : confirmer (review), corriger (correct) ou écarter (reject). Reprise de
-- la fondation, avec :
--
--   * la RÉVISION ATTENDUE obligatoire, comparée APRÈS le verrou : une décision prise sur un
--     état périmé échoue en `LF409` au lieu d'écraser celle prise ailleurs ;
--   * la correction d'une DATE (`user_date`) à côté de celle d'un nombre ;
--   * un motif obligatoire pour corriger ou écarter ;
--   * le journal immuable : avant, après, motif, acteur vérifié, rôle constaté ;
--   * les montants en TEXTE décimal (ni notation exponentielle, ni NaN) ; un montant négatif
--     refusé pour un échéancier, admis pour une liasse (contrepassation) ;
--   * toute clé inconnue refusée, clés d'acteur comprises.
-- Les contrôles sont ré-évalués dans la même transaction.
create or replace function public.lfo_correct_document_extraction_field(
  p_user_id uuid,
  p_payload jsonb
) returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_key text;
  v_field_id uuid;
  v_field public.document_extraction_fields%rowtype;
  v_status text;
  v_family text;
  v_action text := coalesce(nullif(p_payload ->> 'action', ''), 'correct');
  v_reason text := nullif(btrim(coalesce(p_payload ->> 'reason', '')), '');
  v_expected integer;
  v_value numeric;
  v_date date;
  v_before jsonb;
  v_after jsonb;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'Décision invalide' using errcode = 'LF422';
  end if;
  for v_key in select jsonb_object_keys(p_payload) loop
    if v_key not in ('field_id', 'action', 'user_value', 'user_date', 'reason', 'expected_revision') then
      raise exception 'Clé refusée : %', v_key using errcode = 'LF422';
    end if;
  end loop;
  if v_action not in ('correct', 'review', 'reject') then
    raise exception 'Décision inconnue' using errcode = 'LF422';
  end if;
  begin
    v_field_id := (p_payload ->> 'field_id')::uuid;
  exception when invalid_text_representation then
    raise exception 'Identifiant de case invalide' using errcode = 'LF422';
  end;
  if coalesce(jsonb_typeof(p_payload -> 'expected_revision'), 'absent') <> 'number' then
    raise exception 'Révision attendue requise : une décision dit sur quel état elle porte' using errcode = 'LF422';
  end if;
  if (p_payload ->> 'expected_revision') !~ '^[0-9]{1,9}$' then
    raise exception 'Révision attendue invalide' using errcode = 'LF422';
  end if;
  v_expected := (p_payload ->> 'expected_revision')::integer;
  if char_length(coalesce(v_reason, '')) > 500 then
    raise exception 'Motif trop long' using errcode = 'LF422';
  end if;
  if v_action in ('correct', 'reject') and v_reason is null then
    raise exception 'Motif requis pour corriger ou écarter une case' using errcode = 'LF422';
  end if;

  -- Verrou AVANT la comparaison : deux décisions concurrentes se sérialisent ici.
  select * into v_field
    from public.document_extraction_fields
   where id = v_field_id and user_id = p_user_id
   for update;
  if not found then
    raise exception 'Case introuvable' using errcode = 'LF404';
  end if;
  select status, document_family into v_status, v_family
    from public.document_extraction_runs
   where id = v_field.run_id and user_id = p_user_id;
  if v_status not in ('EXTRACTED', 'REVIEWED', 'VALIDATED') then
    raise exception 'Lecture au statut % : ses cases ne se corrigent plus', v_status using errcode = 'LF422';
  end if;
  if v_field.decision_revision <> v_expected then
    raise exception 'Cette case a été décidée ailleurs depuis son affichage : relisez-la avant de décider'
      using errcode = 'LF409';
  end if;

  if v_action = 'correct' then
    if v_field.unit = 'DATE' then
      if p_payload ? 'user_value' then
        raise exception 'Une date se corrige par une date' using errcode = 'LF422';
      end if;
      if coalesce(jsonb_typeof(p_payload -> 'user_date'), 'absent') <> 'string'
         or (p_payload ->> 'user_date') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
        raise exception 'Date corrigée attendue au format AAAA-MM-JJ' using errcode = 'LF422';
      end if;
      begin
        v_date := (p_payload ->> 'user_date')::date;
      exception when datetime_field_overflow or invalid_datetime_format then
        raise exception 'Date corrigée inexistante au calendrier' using errcode = 'LF422';
      end;
    else
      if p_payload ? 'user_date' then
        raise exception 'Un montant se corrige par un montant' using errcode = 'LF422';
      end if;
      if coalesce(jsonb_typeof(p_payload -> 'user_value'), 'absent') <> 'string'
         or (p_payload ->> 'user_value') !~ '^-?[0-9]{1,14}(\.[0-9]{1,6})?$' then
        raise exception
          'Correction sans valeur décimale : corriger vers rien n''est pas une correction, c''est un rejet'
          using errcode = 'LF422';
      end if;
      v_value := (p_payload ->> 'user_value')::numeric;
      if v_family = 'AMORTIZATION_SCHEDULE' and v_value < 0 then
        raise exception 'Un échéancier ne porte pas de montant négatif' using errcode = 'LF422';
      end if;
    end if;
  elsif p_payload ? 'user_value' or p_payload ? 'user_date' then
    raise exception 'Seule une correction porte une valeur' using errcode = 'LF422';
  end if;

  v_before := jsonb_build_object(
    'validation_status', v_field.validation_status,
    'user_value', v_field.user_value::text,
    'user_date', v_field.user_date::text,
    'user_reason', v_field.user_reason
  );

  if v_action = 'reject' then
    update public.document_extraction_fields
       set validation_status = 'REJECTED',
           user_value = null,
           user_date = null,
           user_corrected_at = now(),
           user_reason = v_reason,
           decision_revision = v_field.decision_revision + 1
     where id = v_field_id and user_id = p_user_id;
  elsif v_action = 'review' then
    -- Confirmer la lecture telle qu'imprimée : une correction antérieure est retirée, et
    -- c'est dit dans le journal (avant / après).
    update public.document_extraction_fields
       set validation_status = 'REVIEWED',
           user_value = null,
           user_date = null,
           user_reason = v_reason,
           decision_revision = v_field.decision_revision + 1
     where id = v_field_id and user_id = p_user_id;
  else
    update public.document_extraction_fields
       set validation_status = 'CORRECTED',
           user_value = v_value,
           user_date = v_date,
           user_corrected_at = now(),
           user_reason = v_reason,
           decision_revision = v_field.decision_revision + 1
     where id = v_field_id and user_id = p_user_id;
  end if;

  v_after := jsonb_build_object(
    'validation_status', case v_action when 'reject' then 'REJECTED' when 'review' then 'REVIEWED' else 'CORRECTED' end,
    'user_value', v_value::text,
    'user_date', v_date::text,
    'user_reason', v_reason
  );

  insert into public.document_field_decisions (
    user_id, run_id, field_id, decision_no, action, before_state, after_state, reason, actor_user_id
  ) values (
    p_user_id, v_field.run_id, v_field_id, v_field.decision_revision + 1, upper(v_action),
    v_before, v_after, v_reason, p_user_id
  );

  -- Une décision ramène la lecture en revue : elle n'est plus celle qui avait été validée.
  update public.document_extraction_runs
     set status = 'REVIEWED', reviewed_at = now(), validated_at = null
   where id = v_field.run_id and user_id = p_user_id and status in ('EXTRACTED', 'REVIEWED', 'VALIDATED');

  perform public.lfo_evaluate_document_extraction_checks(
    p_user_id, jsonb_build_object('run_id', v_field.run_id::text)
  );

  return v_field_id;
end;
$$;

revoke all on function
  public.lfo_open_document_extraction(uuid, jsonb),
  public.lfo_append_document_extraction_fields(uuid, jsonb),
  public.lfo_correct_document_extraction_field(uuid, jsonb)
from public, anon, authenticated;
grant execute on function
  public.lfo_open_document_extraction(uuid, jsonb),
  public.lfo_append_document_extraction_fields(uuid, jsonb),
  public.lfo_correct_document_extraction_field(uuid, jsonb)
to service_role;
