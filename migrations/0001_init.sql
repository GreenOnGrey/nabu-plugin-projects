-- +goose Up
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  name_key text NOT NULL,
  instructions text CHECK (instructions IS NULL OR char_length(instructions) <= 8000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, name_key)
);

CREATE INDEX projects_user_activity_idx ON projects(user_id, last_activity_at DESC);

CREATE TABLE project_facts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  text text NOT NULL CHECK (char_length(btrim(text)) BETWEEN 1 AND 1000),
  text_key text NOT NULL,
  search_vector tsvector NOT NULL,
  created_by_kind text NOT NULL CHECK (created_by_kind IN ('user', 'agent')),
  updated_by_kind text NOT NULL CHECK (updated_by_kind IN ('user', 'agent')),
  source_conversation_id uuid,
  source_message_id uuid,
  pinned boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, text_key)
);

CREATE INDEX project_facts_search_idx ON project_facts USING gin(search_vector);
CREATE INDEX project_facts_project_idx ON project_facts(project_id, pinned DESC, updated_at DESC);
CREATE INDEX project_facts_user_idx ON project_facts(user_id);

-- +goose StatementBegin
CREATE FUNCTION project_fact_search_vector(text_value text) RETURNS tsvector
LANGUAGE sql IMMUTABLE AS $$
  SELECT to_tsvector('russian', replace(lower(coalesce(text_value, '')), 'ё', 'е'))
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE FUNCTION project_facts_search_vector_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.search_vector := project_fact_search_vector(NEW.text);
  RETURN NEW;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER project_facts_search_vector_trigger
BEFORE INSERT OR UPDATE OF text ON project_facts
FOR EACH ROW EXECUTE FUNCTION project_facts_search_vector_trigger();

CREATE TABLE project_mounts (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('read_only', 'full_access')),
  status text NOT NULL,
  active_client_id text,
  lease_expires_at timestamptz,
  last_sync_at timestamptz,
  error_code text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE project_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  max_projects integer NOT NULL DEFAULT 20 CHECK (max_projects BETWEEN 1 AND 200),
  max_active_topics integer NOT NULL DEFAULT 10 CHECK (max_active_topics BETWEEN 1 AND 100),
  mounting_enabled boolean NOT NULL DEFAULT true,
  full_access_enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO project_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE project_stats_daily (
  day date PRIMARY KEY,
  projects_count integer NOT NULL,
  bytes_used bigint NOT NULL
);

-- +goose Down
DROP TABLE IF EXISTS project_stats_daily;
DROP TABLE IF EXISTS project_settings;
DROP TABLE IF EXISTS project_mounts;
DROP FUNCTION IF EXISTS project_facts_search_vector_trigger();
DROP TABLE IF EXISTS project_facts;
DROP FUNCTION IF EXISTS project_fact_search_vector(text);
DROP TABLE IF EXISTS projects;
