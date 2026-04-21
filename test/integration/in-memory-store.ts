/**
 * Minimal in-memory Postgres emulator for integration tests.
 *
 * We can't easily spin up a real Postgres in a test worker without
 * testcontainers, which adds dependency weight for marginal gain.
 * Instead, this shim implements exactly the query patterns the app
 * issues — enough to verify the *orchestration* end-to-end while
 * keeping DB-level concerns (real RLS, real HNSW) for manual QA and
 * the Loom demo.
 *
 * If this were production code I'd use pg-mem or testcontainers;
 * I've chosen this for speed of iteration and document it openly in
 * AI_DEV_JOURNAL.md as a deliberate trade-off.
 */

import { PoolClient } from 'pg';

interface Row {
  [k: string]: unknown;
}

interface ConversationRow extends Row {
  id: string;
  user_id: string;
  title: string | null;
  created_at: Date;
  updated_at: Date;
}

interface MessageRow extends Row {
  id: string;
  conversation_id: string;
  user_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  metadata: Record<string, unknown>;
  created_at: Date;
}

interface PersonRow extends Row {
  id: string;
  user_id: string;
  name: string;
  relationship: string | null;
  facts: unknown[];
  first_mentioned_at: Date;
  last_mentioned_at: Date;
}

interface EmbeddingRow extends Row {
  id: string;
  message_id: string | null;
  user_id: string;
  content: string;
  embedding: number[];
  source: 'message' | 'document' | 'memory';
  metadata: Record<string, unknown>;
  created_at: Date;
}

interface MemoryEntryRow extends Row {
  id: string;
  user_id: string;
  content: string;
  category: string;
  entity_id: string | null;
  embedding_id: string | null;
  metadata: Record<string, unknown>;
  created_at: Date;
}

let idSeq = 0;
const newId = (): string => `id-${++idSeq}-${Date.now()}`;

export class InMemoryStore {
  conversations: ConversationRow[] = [];
  messages: MessageRow[] = [];
  people: PersonRow[] = [];
  embeddings: EmbeddingRow[] = [];
  memoryEntries: MemoryEntryRow[] = [];

  reset(): void {
    this.conversations = [];
    this.messages = [];
    this.people = [];
    this.embeddings = [];
    this.memoryEntries = [];
    idSeq = 0;
  }
}

function parseVectorLiteral(v: unknown): number[] {
  if (Array.isArray(v)) return v as number[];
  if (typeof v === 'string' && v.startsWith('[')) {
    return v.slice(1, -1).split(',').map(Number);
  }
  return [];
}

function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

/**
 * Handles the specific SQL statements the app issues. Kept narrow
 * on purpose — tests fail loudly if a new shape shows up so we're
 * never silently emulating the wrong thing.
 */
export function makeFakeClient(store: InMemoryStore, currentUserId: { value: string }): PoolClient {
  const query = async (text: string, params: unknown[] = []): Promise<unknown> => {
    const sql = text.replace(/\s+/g, ' ').trim();

    if (sql.startsWith('BEGIN') || sql.startsWith('COMMIT') || sql.startsWith('ROLLBACK')) {
      return { rows: [] };
    }

    if (sql.startsWith('SELECT set_config')) {
      currentUserId.value = String(params[1]);
      return { rows: [] };
    }

    // ---- conversations ----
    if (sql.startsWith('INSERT INTO conversations')) {
      const row: ConversationRow = {
        id: newId(),
        user_id: String(params[0]),
        title: (params[1] as string) ?? null,
        created_at: new Date(),
        updated_at: new Date(),
      };
      store.conversations.push(row);
      return { rows: [{ id: row.id, title: row.title }] };
    }

    // ---- conversation_messages ----
    if (sql.startsWith('INSERT INTO conversation_messages')) {
      const metadata = params.length >= 5 ? (params[4] as string) : '{}';
      const row: MessageRow = {
        id: newId(),
        conversation_id: String(params[0]),
        user_id: String(params[1]),
        role: params[2] as MessageRow['role'],
        content: String(params[3]),
        metadata: JSON.parse(metadata),
        created_at: new Date(),
      };
      store.messages.push(row);
      return { rows: [{ id: row.id }] };
    }
    if (sql.startsWith('UPDATE conversations SET updated_at')) {
      const c = store.conversations.find((x) => x.id === params[0]);
      if (c) c.updated_at = new Date();
      return { rows: [] };
    }
    if (sql.startsWith('SELECT id, role, content, created_at FROM conversation_messages')) {
      const convId = params[0];
      const limit = params[1] as number;
      const rows = store.messages
        .filter((m) => m.conversation_id === convId && m.user_id === currentUserId.value)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .slice(0, limit)
        .map((m) => ({ id: m.id, role: m.role, content: m.content, created_at: m.created_at }));
      return { rows };
    }

    // ---- people ----
    if (sql.startsWith('SELECT id, name, relationship, facts')) {
      const userId = String(params[0]);
      const name = String(params[1]).toLowerCase();
      const isSubstring = sql.includes('position(LOWER(name)');
      const rows = store.people
        .filter((p) => p.user_id === userId)
        .filter((p) =>
          isSubstring ? name.includes(p.name.toLowerCase()) : p.name.toLowerCase() === name,
        )
        .slice(0, isSubstring ? undefined : 1);
      return { rowCount: rows.length, rows };
    }
    if (sql.startsWith('INSERT INTO people')) {
      const row: PersonRow = {
        id: newId(),
        user_id: String(params[0]),
        name: String(params[1]),
        relationship: (params[2] as string) ?? null,
        facts: JSON.parse(String(params[3])),
        first_mentioned_at: new Date(),
        last_mentioned_at: new Date(),
      };
      store.people.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith('UPDATE people SET facts')) {
      const person = store.people.find((p) => p.id === params[2]);
      if (person) {
        person.facts = JSON.parse(String(params[0]));
        person.relationship = (params[1] as string) ?? person.relationship;
        person.last_mentioned_at = new Date();
      }
      return { rows: person ? [person] : [] };
    }

    // ---- message_embeddings ----
    if (sql.startsWith('INSERT INTO message_embeddings')) {
      const row: EmbeddingRow = {
        id: newId(),
        message_id: (params[0] as string) ?? null,
        user_id: String(params[1]),
        content: String(params[2]),
        embedding: parseVectorLiteral(params[3]),
        source: params[4] as EmbeddingRow['source'],
        metadata: JSON.parse(String(params[5])),
        created_at: new Date(),
      };
      store.embeddings.push(row);
      return { rows: [{ id: row.id }] };
    }
    if (sql.includes('SELECT id, content, source, 1 - (embedding <=> $1::vector)')) {
      const queryVec = parseVectorLiteral(params[0]);
      const limit = params[1] as number;
      const sources = (params[2] as string[] | undefined) ?? undefined;
      const rows = store.embeddings
        .filter((e) => e.user_id === currentUserId.value)
        .filter((e) => !sources || sources.includes(e.source))
        .map((e) => ({
          id: e.id,
          content: e.content,
          source: e.source,
          similarity: cosine(queryVec, e.embedding).toString(),
          created_at: e.created_at,
        }))
        .sort((a, b) => parseFloat(b.similarity) - parseFloat(a.similarity))
        .slice(0, limit);
      return { rows };
    }
    if (sql.startsWith('SELECT id, content, source, created_at FROM message_embeddings')) {
      const limit = params[0] as number;
      const rows = store.embeddings
        .filter((e) => e.user_id === currentUserId.value)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .slice(0, limit)
        .map((e) => ({
          id: e.id,
          content: e.content,
          source: e.source,
          created_at: e.created_at,
        }));
      return { rows };
    }

    // ---- memory_entries ----
    if (sql.startsWith('INSERT INTO memory_entries')) {
      const row: MemoryEntryRow = {
        id: newId(),
        user_id: String(params[0]),
        content: String(params[1]),
        category: String(params[2]),
        entity_id: (params[3] as string) ?? null,
        embedding_id: (params[4] as string) ?? null,
        metadata: JSON.parse(String(params[5])),
        created_at: new Date(),
      };
      store.memoryEntries.push(row);
      return { rows: [row] };
    }

    throw new Error(`InMemoryStore: unhandled SQL pattern: ${sql.slice(0, 120)}`);
  };

  return { query, release: () => undefined } as unknown as PoolClient;
}
