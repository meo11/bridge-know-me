import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../common/database.service';

export type Sentiment = 'positive' | 'negative' | 'neutral';
export type FactSource = 'conversation' | 'document';

export interface PersonFact {
  text: string;
  source: FactSource;
  first_seen: string; // ISO date
  sentiment?: Sentiment;
}

export interface Person {
  id: string;
  name: string;
  relationship: string | null;
  facts: PersonFact[];
  firstMentionedAt: Date;
  lastMentionedAt: Date;
}

export interface UpsertPersonInput {
  name: string;
  relationship?: string | null;
  newFacts: PersonFact[];
}

interface PersonRow {
  id: string;
  name: string;
  relationship: string | null;
  facts: unknown; // JSONB — validated when read
  first_mentioned_at: Date;
  last_mentioned_at: Date;
}

/**
 * Manages the `people` table. All operations are idempotent on
 * (user_id, name): repeated extractions merge facts into an
 * existing row rather than creating duplicates.
 */
@Injectable()
export class EntityService {

  constructor(private readonly db: DatabaseService) {}

  /**
   * Insert a new person or merge new facts into an existing one.
   * Deduplication: a fact is considered duplicate if its text
   * matches an existing fact case-insensitively (trimmed).
   */
  async upsertPerson(userId: string, input: UpsertPersonInput): Promise<Person> {
    const trimmedName = input.name.trim();
    if (trimmedName.length === 0) {
      throw new Error('Person name cannot be empty');
    }

    return this.db.withUser(userId, async (client) => {
      // Fetch existing record (if any) for merge logic.
      const existing = await client.query<PersonRow>(
        `SELECT id, name, relationship, facts, first_mentioned_at, last_mentioned_at
           FROM people
          WHERE user_id = $1 AND LOWER(name) = LOWER($2)
          LIMIT 1`,
        [userId, trimmedName],
      );

      if (existing.rowCount && existing.rows[0]) {
        const row = existing.rows[0];
        const currentFacts = this.parseFacts(row.facts);
        const mergedFacts = this.mergeFacts(currentFacts, input.newFacts);
        // Keep the first relationship we learned unless the new
        // input supplies one and the old one was null.
        const nextRelationship =
          row.relationship ?? input.relationship ?? null;

        const { rows } = await client.query<PersonRow>(
          `UPDATE people
              SET facts              = $1::jsonb,
                  relationship       = $2,
                  last_mentioned_at  = NOW(),
                  updated_at         = NOW()
            WHERE id = $3
          RETURNING id, name, relationship, facts, first_mentioned_at, last_mentioned_at`,
          [JSON.stringify(mergedFacts), nextRelationship, row.id],
        );
        return this.hydrate(rows[0]);
      }

      const { rows } = await client.query<PersonRow>(
        `INSERT INTO people (user_id, name, relationship, facts)
         VALUES ($1, $2, $3, $4::jsonb)
         RETURNING id, name, relationship, facts, first_mentioned_at, last_mentioned_at`,
        [
          userId,
          trimmedName,
          input.relationship ?? null,
          JSON.stringify(input.newFacts),
        ],
      );
      return this.hydrate(rows[0]);
    });
  }

  async findByName(userId: string, name: string): Promise<Person | null> {
    return this.db.withUser(userId, async (client) => {
      const { rows } = await client.query<PersonRow>(
        `SELECT id, name, relationship, facts, first_mentioned_at, last_mentioned_at
           FROM people
          WHERE user_id = $1 AND LOWER(name) = LOWER($2)
          LIMIT 1`,
        [userId, name],
      );
      return rows[0] ? this.hydrate(rows[0]) : null;
    });
  }

  /** Fetch all people whose names appear in the given text (case-insensitive). */
  async findMentioned(userId: string, text: string): Promise<Person[]> {
    return this.db.withUser(userId, async (client) => {
      const { rows } = await client.query<PersonRow>(
        `SELECT id, name, relationship, facts, first_mentioned_at, last_mentioned_at
           FROM people
          WHERE user_id = $1
            AND position(LOWER(name) IN LOWER($2)) > 0`,
        [userId, text],
      );
      return rows.map((r) => this.hydrate(r));
    });
  }

  // ----- internals -----

  private parseFacts(raw: unknown): PersonFact[] {
    if (!Array.isArray(raw)) return [];
    return raw.filter((f): f is PersonFact => {
      if (typeof f !== 'object' || f === null) return false;
      const candidate = f as Record<string, unknown>;
      return (
        typeof candidate.text === 'string' &&
        typeof candidate.source === 'string' &&
        typeof candidate.first_seen === 'string'
      );
    });
  }

  private mergeFacts(current: PersonFact[], incoming: PersonFact[]): PersonFact[] {
    const seen = new Set(current.map((f) => f.text.trim().toLowerCase()));
    const merged = [...current];
    for (const fact of incoming) {
      const key = fact.text.trim().toLowerCase();
      if (key.length === 0) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(fact);
    }
    return merged;
  }

  private hydrate(row: PersonRow): Person {
    return {
      id: row.id,
      name: row.name,
      relationship: row.relationship,
      facts: this.parseFacts(row.facts),
      firstMentionedAt: row.first_mentioned_at,
      lastMentionedAt: row.last_mentioned_at,
    };
  }
}
