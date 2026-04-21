import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { VoyageEmbeddings } from '@langchain/community/embeddings/voyage';

/**
 * Result returned by the embedding service. When the upstream
 * provider is unavailable, `degraded` is true and `vector` is
 * null — callers fall back to recency-based retrieval.
 */
export interface EmbeddingResult {
  vector: number[] | null;
  degraded: boolean;
  model: string;
}

@Injectable()
export class EmbeddingService {
  private readonly logger = new Logger(EmbeddingService.name);
  private readonly embedder: VoyageEmbeddings;
  private readonly model: string;
  private readonly dimensions: number;
  private readonly timeoutMs: number;

  constructor(private readonly config: ConfigService) {
    this.model = this.config.getOrThrow<string>('EMBEDDING_MODEL');
    this.dimensions = this.config.getOrThrow<number>('EMBEDDING_DIMENSIONS');
    this.timeoutMs = this.config.getOrThrow<number>('SEMANTIC_SEARCH_TIMEOUT_MS');

    this.embedder = new VoyageEmbeddings({
      apiKey: this.config.getOrThrow<string>('VOYAGE_API_KEY'),
      modelName: this.model,
    });
  }

  /** Embed a single string. Returns degraded=true if the call fails or times out. */
  async embed(text: string): Promise<EmbeddingResult> {
    try {
      const vector = await this.withTimeout(
        this.embedder.embedQuery(text),
        this.timeoutMs * 5, // embedding calls can be slower than search
      );
      if (vector.length !== this.dimensions) {
        this.logger.error(
          `Embedding dimension mismatch: expected ${this.dimensions}, got ${vector.length}`,
        );
        return { vector: null, degraded: true, model: this.model };
      }
      return { vector, degraded: false, model: this.model };
    } catch (err) {
      this.logger.warn(
        `Embedding call failed, degrading to recency fallback: ${(err as Error).message}`,
      );
      return { vector: null, degraded: true, model: this.model };
    }
  }

  /** Embed multiple strings in a single batch call. */
  async embedBatch(texts: string[]): Promise<EmbeddingResult[]> {
    if (texts.length === 0) return [];
    try {
      const vectors = await this.withTimeout(
        this.embedder.embedDocuments(texts),
        this.timeoutMs * 10,
      );
      return vectors.map((vector) => ({
        vector: vector.length === this.dimensions ? vector : null,
        degraded: vector.length !== this.dimensions,
        model: this.model,
      }));
    } catch (err) {
      this.logger.warn(
        `Batch embedding failed, returning degraded results: ${(err as Error).message}`,
      );
      return texts.map(() => ({ vector: null, degraded: true, model: this.model }));
    }
  }

  private async withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    return Promise.race([
      p,
      new Promise<T>((_, reject) =>
        setTimeout(() => reject(new Error(`embedding timeout after ${ms}ms`)), ms),
      ),
    ]);
  }
}
