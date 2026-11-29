-- Paytech: electronic signing of employee letters, with automatic upload of the signed copy to PaySpace.
-- Run once in Supabase -> SQL Editor (project vqbchnbjzqfzfkdoqhhf).

-- ── PaySpace credentials, per client ─────────────────────────────────────────
-- The secret is stored ENCRYPTED (AES-GCM, key = LETTERS_ENCRYPTION_KEY edge secret). No policies are
-- created on purpose: nothing in the browser can read this table, only the edge functions (service role).
create table if not exists public.payspace_credentials (
  client_id        uuid primary key references public.clients(id) on delete cascade,
  environment      text not null default 'production',
  token_url        text not null,
  api_url          text not null,
  company_id       text not null,
  scope            text,
  ps_client_id     text not null,
  ps_client_secret_enc text not null,
  updated_at       timestamptz not null default now()
);
alter table public.payspace_credentials enable row level security;

-- ── One batch = one letter run for one client ────────────────────────────────
create table if not exists public.letter_batches (
  id             uuid primary key default gen_random_uuid(),
  created_at     timestamptz not null default now(),
  client_id      uuid not null references public.clients(id) on delete cascade,
  title          text not null,
  classification text not null default 'General',
  description    text,
  created_by     text,
  notify_emails  text[] not null default '{}',
  completed_notified_at timestamptz
);

-- ── One request = one letter to one employee ─────────────────────────────────
create table if not exists public.letter_requests (
  id              uuid primary key default gen_random_uuid(),
  batch_id        uuid not null references public.letter_batches(id) on delete cascade,
  client_id       uuid not null references public.clients(id) on delete cascade,
  employee_number text not null,
  employee_name   text,
  employee_email  text,
  file_name       text not null,
  pdf_path        text,                         -- storage path of the unsigned letter
  signed_pdf_path text,                         -- storage path of the signed letter
  token_hash      text unique,                  -- sha256 of the one-time link token (the token itself is never stored)
  status          text not null default 'pending'
                  check (status in ('pending','sent','viewed','signed','declined','expired','send_failed')),
  expires_at      timestamptz,
  sent_at         timestamptz,
  viewed_at       timestamptz,
  signed_at       timestamptz,
  signer_name     text,
  signature_type  text,
  signer_ip       text,
  signer_user_agent text,
  doc_hash        text,                         -- sha256 of the unsigned PDF, printed on the certificate
  signed_hash     text,                         -- sha256 of the final signed PDF
  decline_reason  text,
  reminder_count  int not null default 0,
  last_reminder_at timestamptz,
  send_error      text,
  upload_status   text not null default 'not_due'
                  check (upload_status in ('not_due','pending','uploaded','failed')),
  upload_message  text,
  upload_attempts int not null default 0,
  uploaded_at     timestamptz,
  payspace_attachment_id text,
  created_at      timestamptz not null default now()
);
create index if not exists letter_requests_batch_idx  on public.letter_requests (batch_id);
create index if not exists letter_requests_status_idx on public.letter_requests (status, upload_status);

alter table public.letter_batches  enable row level security;
alter table public.letter_requests enable row level security;

-- Admins can read (for the Signing Report). All writes go through edge functions (service role).
drop policy if exists "Admins read letter_batches" on public.letter_batches;
create policy "Admins read letter_batches" on public.letter_batches for select
  using ((auth.jwt() -> 'user_metadata' ->> 'role') = 'admin');
drop policy if exists "Admins read letter_requests" on public.letter_requests;
create policy "Admins read letter_requests" on public.letter_requests for select
  using ((auth.jwt() -> 'user_metadata' ->> 'role') = 'admin');

grant select on public.letter_batches, public.letter_requests to authenticated;
grant select, insert, update, delete on public.payspace_credentials, public.letter_batches, public.letter_requests to service_role;

-- ── Private storage for the letters (no public access, no browser policies) ─
insert into storage.buckets (id, name, public) values ('letters', 'letters', false)
on conflict (id) do nothing;
