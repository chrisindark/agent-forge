-- L9.1 app role, grants, and Supabase role isolation (ADR 0005).
-- Runtime connects as agent_forge_app (NOBYPASSRLS, NOSUPERUSER, no DDL).
-- Privileged/service roles are trusted server-only and never used in request handlers.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_forge_app') THEN
    CREATE ROLE agent_forge_app LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

ALTER ROLE agent_forge_app NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
ALTER ROLE agent_forge_app SET statement_timeout = '30s';
ALTER ROLE agent_forge_app SET idle_in_transaction_session_timeout = '30s';

GRANT USAGE ON SCHEMA public TO agent_forge_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO agent_forge_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO agent_forge_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO agent_forge_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO agent_forge_app;

-- Migration tracking and any admin-only objects are unreachable by the app role.
DO $$
BEGIN
  IF to_regclass('public.agent_forge_schema_migrations') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON TABLE public.agent_forge_schema_migrations FROM agent_forge_app';
    EXECUTE 'REVOKE ALL ON TABLE public.agent_forge_schema_migrations FROM PUBLIC';
  END IF;
END
$$;

-- Supabase/PostgREST roles are not used for these backend tables: deny by default.
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', role_name);
      EXECUTE format('REVOKE USAGE ON SCHEMA public FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
