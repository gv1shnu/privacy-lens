create table if not exists sites (
  site_id text primary key,
  domain text not null unique,
  source text not null check (source in ('tranco', 'reference', 'manual')),
  source_list_id text,
  source_rank integer,
  rank_band text,
  first_discovered_at timestamptz not null,
  last_scanned_at timestamptz,
  next_scan_at timestamptz,
  eligibility_status text not null default 'eligible' check (eligibility_status in
    ('eligible', 'cooldown', 'robots_disallowed', 'retired_blocked', 'retired_failed', 'excluded')),
  consecutive_failures integer not null default 0,
  consecutive_blocks integer not null default 0
);

create table if not exists runs (
  run_id bigint generated always as identity primary key,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'running' check (status in ('running', 'collected', 'published', 'awaiting_review', 'failed')),
  scanner_version text not null,
  config jsonb not null,
  diagnostics jsonb
);

-- One row per day records which list and seed produced that day's sample.
create table if not exists selections (
  run_day date primary key,
  source_list_id text not null,
  list_retrieved_at timestamptz not null,
  list_sha256 text not null,
  seed text not null,
  selected_at timestamptz not null
);

create table if not exists queue (
  queue_id text primary key,
  run_day date not null,
  site_id text not null references sites,
  browser text not null,
  kind text not null check (kind in ('discovery', 'revisit', 'reference', 'manual')),
  status text not null default 'pending' check (status in ('pending', 'running', 'done', 'skipped', 'expired', 'cancelled')),
  attempts integer not null default 0,
  selected_at timestamptz not null,
  unique (run_day, site_id, browser)
);
create index if not exists queue_status on queue (status, run_day);

create table if not exists scans (
  scan_id text primary key,
  queue_id text not null unique references queue,
  site_id text not null references sites,
  domain text not null,
  requested_url_redacted text not null,
  final_domain text,
  browser text not null,
  browser_version text,
  cookie_policy text,
  scanned_at timestamptz not null,
  scan_status text not null check (scan_status in ('complete', 'partial', 'blocked', 'failed', 'unsupported')),
  http_status integer,
  consent_state text not null,
  visit_kind text not null,
  source text not null,
  source_list_id text,
  source_rank integer,
  rank_band text,
  known_tracker_count integer,
  other_third_party_host_count integer,
  cookie_count integer,
  third_party_cookie_count integer,
  browser_signal_count integer,
  form_category_count integer,
  page_text_length integer,
  unsupported_signals text,
  privacy_score integer,
  score_version text not null,
  scanner_version text not null,
  duration_ms integer,
  attempt_count integer not null,
  error_code text,
  check (privacy_score is null or scan_status = 'complete'),
  check (scan_status in ('complete', 'partial') or (known_tracker_count is null and cookie_count is null and browser_signal_count is null))
);
create index if not exists scans_site on scans (site_id, scanned_at);

create table if not exists tracker_observations (
  observation_id text primary key,
  scan_id text not null references scans,
  provider text not null,
  category text not null,
  is_tracking_category boolean not null,
  observed_host text not null,
  matched_rule text not null,
  rule_version text not null,
  evidence_type text not null
);
create table if not exists browser_signals (
  signal_id text primary key,
  scan_id text not null references scans,
  signal_type text not null,
  evidence_source text not null,
  caller_host text,
  interpretation text not null
);
create table if not exists cookie_observations (
  cookie_observation_id text primary key,
  scan_id text not null references scans,
  cookie_domain text not null,
  third_party boolean not null,
  persistent boolean not null,
  secure boolean not null,
  http_only boolean not null,
  same_site text
);
create table if not exists form_observations (
  form_observation_id text primary key,
  scan_id text not null references scans,
  field_category text not null,
  evidence_source text not null
);

create table if not exists publications (
  publication_id bigint generated always as identity primary key,
  dataset text not null,
  content_hash text not null,
  status text not null check (status in ('uploading', 'published', 'failed')),
  version_before integer,
  version_notes text not null,
  scan_hashes jsonb not null, -- new scans in this upload: {scan_id: row_hash}
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  error text
);
-- What each published row looked like, so a later export cannot lose or alter it.
create table if not exists published_scans (
  scan_id text primary key references scans,
  row_hash text not null,
  schema_version text not null,
  publication_id bigint not null references publications
);
