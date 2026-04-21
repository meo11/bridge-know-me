import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DatabaseService } from '../../common/database.service';
import { EmbeddingService } from '../../embeddings/services/embedding.service';

export type EmbeddingSource = 'message' | 'document' | 'memory';

export interface SemanticSearchResult {
  id: string;
  content: string;
  source: EmbeddingSource;
  similarity: number; // 0..1, higher is more similar
  createdAt: Date;
}

export interface SearchOptions {
  topK?: number;
  sources?: EmbeddingSource[];
}

interface VectorRow {
  id: string;
  content: string;
  source: EmbeddingSource;
  similarity: string; // pg returns numeric as string
  created_at: Date;
}

interface RecencyRow {
  id: string;
  content: string;
  source: EmbeddingSource;
  created_at: Date;
}

/**
 * Unified semantic search across conversation messages and
 * document chunks. Falls back to recency-ordered results when
 * the embedding service is degraded (NFR3).
 */
@Injectable()
export class SemanticSearchService {
  private readonly logger = new Logger(SemanticSearchService.name);
  private readonly defaultTopK: number;
  private readonly recencyLimit: number;

  constructor(
    private readonly db: DatabaseService,
    private readonly embeddings: EmbeddingService,
    config: ConfigService,
  ) {
    this.defaultTopK = config.getOrThrow<number>('SEMANTIC_SEARCH_TOP_K');
    this.recencyLimit = config.getOrThrow<number>('RECENCY_FALLBACK_LIMIT');
  }

  async search(
    userId: string,
    query: string,
    options: SearchOptions = {},
  ): Promise<SemanticSearchResult[]> {
    const topK = options.topK ?? this.defaultTopK;
    const sources = options.sources;

    const embedding = await this.embeddings.embed(query);
    if (embedding.degraded || embedding.vector === null) {
      this.logger.warn('Semantic search degraded — using recency fallback');
      return this.recencyFallback(userId, topK, sources);
    }

    return this.vectorSearch(userId, embedding.vector, topK, sources);
  }

  private async vectorSearch(
    userId: string,
    vector: number[],
    topK: number,
    sources: EmbeddingSource[] | undefined,
  ): Promise<SemanticSearchResult[]> {
    // pgvector accepts a string-formatted vector literal: '[0.1,0.2,...]'
    const vectorLiteral = `[${vector.join(',')}]`;

    return this.db.withUser(userId, async (client) => {
      const params: unknown[] = [vectorLiteral, topK];
      let sourceClause = '';
      if (sources && sources.length > 0) {
        params.push(sources);
        sourceClause = `AND source = ANY($3::text[])`;
      }

      const { rows } = await client.query<VectorRow>(
        `
        SELECT
          id,
          content,
          source,
          1 - (embedding <=> $1::vector) AS similarity,
          created_at
        FROM message_embeddings
        WHERE TRUE
          ${sourceClause}
        ORDER BY embedding <=> $1::vector
        LIMIT $2
        `,
        params,
      );

      return rows.map((r) => ({
        id: r.id,
        content: r.content,
        source: r.source,
        similarity: parseFloat(r.similarity),
        createdAt: r.created_at,
      }));
    });
  }

  private async recencyFallback(
    userId: string,
    topK: number,
    sources: EmbeddingSource[] | undefined,
  ): Promise<SemanticSearchResult[]> {
    const limit = Math.min(topK, this.recencyLimit);

    return this.db.withUser(userId, async (client) => {
      const params: unknown[] = [limit];
      let sourceClause = '';
      if (sources && sources.length > 0) {
        params.push(sources);
        sourceClause = `AND source = ANY($2::text[])`;
      }

      const { rows } = await client.query<RecencyRow>(
        `
        SELECT id, content, source, created_at
        FROM message_embeddings
        WHERE TRUE
          ${sourceClause}
        ORDER BY created_at DESC
        LIMIT $1
        `,
        params,
      );

      return rows.map((r) => ({
        id: r.id,
        content: r.content,
        source: r.source,
        similarity: 0, // unknown without a vector to compare against
        createdAt: r.created_at,
      }));
    });
  }

  /** Persist an embedding row. Returns the new row id. */
  async storeEmbedding(
    userId: string,
    content: string,
    vector: number[],
    source: EmbeddingSource,
    messageId: string | null,
    metadata: Record<string, unknown> = {},
  ): Promise<string> {
    const vectorLiteral = `[${vector.join(',')}]`;
    return this.db.withUser(userId, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `
        INSERT INTO message_embeddings
          (message_id, user_id, content, embedding, source, metadata)
        VALUES ($1, $2, $3, $4::vector, $5, $6::jsonb)
        RETURNING id
        `,
        [messageId, userId, content, vectorLiteral, source, JSON.stringify(metadata)],
      );
      return rows[0].id;
    });
  }
}
