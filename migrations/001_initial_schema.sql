-- ============================================================
--  Bridge "Know Me" — initial schema
--  Runs automatically on first `docker-compose up` because this
--  file is mounted into /docker-entrypoint-initdb.d.
-- ============================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS vector;

-- ------------------------------------------------------------
-- conversations
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS conversations (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id     UUID NOT NULL,
  status      TEXT NOT NULL DEFAULT 'active',
  title       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversations_user
  ON conversations (user_id, updated_at DESC);

-- ------------------------------------------------------------
-- conversation_messages
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS conversation_messages (
  id               UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  conversation_id  UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id          UUID NOT NULL,
  role             TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content          TEXT NOT NULL,
  metadata         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation
  ON conversation_messages (conversation_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_user
  ON conversation_messages (user_id, created_at DESC);

-- ------------------------------------------------------------
-- people
-- One row per person the user has mentioned. `facts` is a JSONB
-- array of { text, source, first_seen, sentiment? } objects so
-- the agent can reconstruct relationship arcs over time.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS people (
  id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id             UUID NOT NULL,
  name                TEXT NOT NULL,
  relationship        TEXT,
  facts               JSONB NOT NULL DEFAULT '[]'::jsonb,
  first_mentioned_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_mentioned_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Deduplication key: one person per (user, lowercased name)
  UNIQUE (user_id, name)
);

CREATE INDEX IF NOT EXISTS idx_people_user_name
  ON people (user_id, LOWER(name));

-- ------------------------------------------------------------
-- message_embeddings
-- Unified vector store for both conversation messages and
-- document chunks. `source` disambiguates them.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS message_embeddings (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  message_id  UUID REFERENCES conversation_messages(id) ON DELETE CASCADE,
  user_id     UUID NOT NULL,
  content     TEXT NOT NULL,
  embedding   vector(1024) NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('message', 'document', 'memory')),
  metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- HNSW index for fast approximate nearest-neighbour search
-- (cosine distance matches Voyage AI's normalized embeddings)
CREATE INDEX IF NOT EXISTS idx_message_embeddings_hnsw
  ON message_embeddings
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_message_embeddings_user_source
  ON message_embeddings (user_id, source);

-- ------------------------------------------------------------
-- memory_entries
-- Structured facts extracted by the LangGraph pipeline, linked
-- back to a person (optional) and the embedding that stored them.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_entries (
  id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id       UUID NOT NULL,
  content       TEXT NOT NULL,
  category      TEXT NOT NULL
                CHECK (category IN ('fact', 'preference', 'relationship', 'emotion')),
  entity_id     UUID REFERENCES people(id) ON DELETE SET NULL,
  embedding_id  UUID REFERENCES message_embeddings(id) ON DELETE SET NULL,
  metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_memory_entries_user
  ON memory_entries (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_entries_entity
  ON memory_entries (entity_id);

-- ------------------------------------------------------------
-- Row-Level Security
-- Scoped to a per-request setting `app.current_user_id` which
-- the NestJS repository layer sets at the top of each query
-- via `SET LOCAL app.current_user_id = $1`.
-- ------------------------------------------------------------
ALTER TABLE conversations          ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_messages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE people                 ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_embeddings     ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_entries         ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'conversations',
    'conversation_messages',
    'people',
    'message_embeddings',
    'memory_entries'
  ] LOOP
    EXECUTE format(
      'CREATE POLICY %I_user_isolation ON %I
         USING (user_id::text = current_setting(''app.current_user_id'', true))
         WITH CHECK (user_id::text = current_setting(''app.current_user_id'', true));',
      t, t
    );
  END LOOP;
END $$;

-- Application role used by the backend. Does NOT bypass RLS.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bridge_app') THEN
    CREATE ROLE bridge_app LOGIN PASSWORD 'bridge_local_dev';
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO bridge_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO bridge_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO bridge_app;
