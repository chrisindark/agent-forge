-- Agent Forge canonical Supabase schema (L9.1 / ADR 0005).
-- Tenant = workspace/billing/authz boundary; Gmail accounts are tenant-owned.
-- Triage rows carry both tenant_id and account_id.

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT,
  plan TEXT NOT NULL DEFAULT 'personal',
  max_gmail_accounts INTEGER NOT NULL DEFAULT 1 CHECK (max_gmail_accounts > 0),
  owner_user_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tenant_members (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_tenant_members_user_id ON tenant_members (user_id);

CREATE TABLE IF NOT EXISTS gmail_accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  label TEXT,
  email_address TEXT,
  encrypted_refresh_token TEXT,
  encrypted_access_token TEXT,
  token_key_version TEXT,
  status TEXT NOT NULL DEFAULT 'connected',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_gmail_accounts_tenant_id ON gmail_accounts (tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_gmail_accounts_tenant_email
  ON gmail_accounts (tenant_id, lower(email_address))
  WHERE email_address IS NOT NULL;

CREATE TABLE IF NOT EXISTS processed_messages (
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  run_id TEXT,
  subject TEXT,
  sender TEXT,
  received_at TEXT,
  category TEXT NOT NULL,
  importance TEXT NOT NULL,
  urgency TEXT NOT NULL,
  action_required BOOLEAN NOT NULL,
  suggested_action TEXT,
  confidence DOUBLE PRECISION NOT NULL,
  labels_applied JSONB NOT NULL DEFAULT '[]'::jsonb,
  labels_removed JSONB NOT NULL DEFAULT '[]'::jsonb,
  retained_in_inbox BOOLEAN NOT NULL,
  status TEXT NOT NULL,
  processed_at TEXT NOT NULL,
  error TEXT,
  PRIMARY KEY (account_id, message_id)
);

CREATE TABLE IF NOT EXISTS checkpoints (
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  query TEXT NOT NULL,
  page_token TEXT,
  next_page_token TEXT,
  total_processed INTEGER NOT NULL DEFAULT 0,
  last_message_date TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, query)
);

CREATE TABLE IF NOT EXISTS triage_runs (
  run_id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  command TEXT NOT NULL,
  query TEXT,
  dry_run BOOLEAN NOT NULL,
  allow_archiving BOOLEAN NOT NULL,
  total_scanned INTEGER NOT NULL DEFAULT 0,
  total_processed INTEGER NOT NULL DEFAULT 0,
  total_skipped INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  parent_run_id TEXT,
  steps INTEGER,
  total_tokens INTEGER,
  estimated_cost_usd DOUBLE PRECISION,
  error_kind TEXT
);

CREATE TABLE IF NOT EXISTS run_events (
  event_seq BIGSERIAL PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL,
  parent_run_id TEXT,
  seq INTEGER NOT NULL,
  ts TEXT NOT NULL,
  level TEXT NOT NULL,
  source TEXT NOT NULL,
  type TEXT NOT NULL,
  agent TEXT,
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  data_json TEXT NOT NULL,
  CONSTRAINT run_events_run_seq_unique UNIQUE (run_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_processed_messages_scope_status
  ON processed_messages (tenant_id, account_id, status);
CREATE INDEX IF NOT EXISTS idx_processed_messages_scope_category
  ON processed_messages (tenant_id, account_id, category);
CREATE INDEX IF NOT EXISTS idx_processed_messages_scope_processed_at
  ON processed_messages (tenant_id, account_id, processed_at);
CREATE INDEX IF NOT EXISTS idx_processed_messages_scope_run_id
  ON processed_messages (tenant_id, account_id, run_id);
CREATE INDEX IF NOT EXISTS idx_triage_runs_scope_started
  ON triage_runs (tenant_id, account_id, started_at);
CREATE INDEX IF NOT EXISTS idx_run_events_scope_seq
  ON run_events (tenant_id, account_id, event_seq);
CREATE INDEX IF NOT EXISTS idx_run_events_ts ON run_events (ts);
CREATE INDEX IF NOT EXISTS idx_run_events_parent ON run_events (parent_run_id);
