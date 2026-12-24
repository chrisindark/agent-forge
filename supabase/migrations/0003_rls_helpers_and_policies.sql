-- L9.3 RLS helpers & policies (ADR 0005 D2/D4).
-- Helpers return NULL/false when transaction-local context is unset (fail closed).

CREATE OR REPLACE FUNCTION public.current_tenant_id() RETURNS text
LANGUAGE sql STABLE
AS $$ SELECT NULLIF(current_setting('app.current_tenant_id', true), '') $$;

CREATE OR REPLACE FUNCTION public.current_account_id() RETURNS text
LANGUAGE sql STABLE
AS $$ SELECT NULLIF(current_setting('app.current_account_id', true), '') $$;

CREATE OR REPLACE FUNCTION public.current_user_id() RETURNS uuid
LANGUAGE sql STABLE
AS $$
  SELECT CASE
    WHEN NULLIF(current_setting('app.current_user_id', true), '') IS NULL THEN NULL
    ELSE NULLIF(current_setting('app.current_user_id', true), '')::uuid
  END
$$;

CREATE OR REPLACE FUNCTION public.is_tenant_member(target_tenant_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.tenant_members tm
    WHERE tm.tenant_id = target_tenant_id
      AND tm.user_id = public.current_user_id()
  )
$$;

REVOKE ALL ON FUNCTION public.is_tenant_member(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_tenant_member(text) TO agent_forge_app;

CREATE OR REPLACE FUNCTION public.is_tenant_owner(target_tenant_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.tenants t
    WHERE t.id = target_tenant_id
      AND t.owner_user_id = public.current_user_id()
  )
$$;

REVOKE ALL ON FUNCTION public.is_tenant_owner(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_tenant_owner(text) TO agent_forge_app;

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE gmail_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE processed_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE triage_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenants_scope ON tenants;
CREATE POLICY tenants_scope ON tenants
  FOR ALL TO agent_forge_app
  USING (
    id = public.current_tenant_id()
    AND (public.is_tenant_member(id) OR public.is_tenant_owner(id))
  )
  WITH CHECK (
    id = public.current_tenant_id()
    AND (public.is_tenant_member(id) OR owner_user_id = public.current_user_id())
  );

DROP POLICY IF EXISTS tenant_members_scope ON tenant_members;
CREATE POLICY tenant_members_scope ON tenant_members
  FOR ALL TO agent_forge_app
  USING (tenant_id = public.current_tenant_id() AND public.is_tenant_member(tenant_id))
  WITH CHECK (
    tenant_id = public.current_tenant_id()
    AND (public.is_tenant_member(tenant_id) OR public.is_tenant_owner(tenant_id))
  );

DROP POLICY IF EXISTS gmail_accounts_scope ON gmail_accounts;
CREATE POLICY gmail_accounts_scope ON gmail_accounts
  FOR ALL TO agent_forge_app
  USING (tenant_id = public.current_tenant_id() AND public.is_tenant_member(tenant_id))
  WITH CHECK (tenant_id = public.current_tenant_id() AND public.is_tenant_member(tenant_id));

DROP POLICY IF EXISTS processed_messages_scope ON processed_messages;
CREATE POLICY processed_messages_scope ON processed_messages
  FOR ALL TO agent_forge_app
  USING (
    tenant_id = public.current_tenant_id()
    AND account_id = public.current_account_id()
  )
  WITH CHECK (
    tenant_id = public.current_tenant_id()
    AND account_id = public.current_account_id()
  );

DROP POLICY IF EXISTS checkpoints_scope ON checkpoints;
CREATE POLICY checkpoints_scope ON checkpoints
  FOR ALL TO agent_forge_app
  USING (
    tenant_id = public.current_tenant_id()
    AND account_id = public.current_account_id()
  )
  WITH CHECK (
    tenant_id = public.current_tenant_id()
    AND account_id = public.current_account_id()
  );

DROP POLICY IF EXISTS triage_runs_scope ON triage_runs;
CREATE POLICY triage_runs_scope ON triage_runs
  FOR ALL TO agent_forge_app
  USING (
    tenant_id = public.current_tenant_id()
    AND account_id = public.current_account_id()
  )
  WITH CHECK (
    tenant_id = public.current_tenant_id()
    AND account_id = public.current_account_id()
  );

DROP POLICY IF EXISTS run_events_scope ON run_events;
CREATE POLICY run_events_scope ON run_events
  FOR ALL TO agent_forge_app
  USING (
    tenant_id = public.current_tenant_id()
    AND account_id = public.current_account_id()
  )
  WITH CHECK (
    tenant_id = public.current_tenant_id()
    AND account_id = public.current_account_id()
  );
