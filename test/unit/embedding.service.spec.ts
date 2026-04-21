import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ConfigService } from '@nestjs/config';
import { EmbeddingService } from '../../src/embeddings/services/embedding.service';
import { fixtureVector } from '../fixtures/fixtures';

const mockEmbedQuery = vi.fn();
const mockEmbedDocuments = vi.fn();

vi.mock('@langchain/community/embeddings/voyage', () => ({
  VoyageEmbeddings: vi.fn().mockImplementation(() => ({
    embedQuery: mockEmbedQuery,
    embedDocuments: mockEmbedDocuments,
  })),
}));

function buildConfig(overrides: Record<string, unknown> = {}): ConfigService {
  const values: Record<string, unknown> = {
    VOYAGE_API_KEY: 'test-key',
    EMBEDDING_MODEL: 'voyage-3.5',
    EMBEDDING_DIMENSIONS: 1024,
    SEMANTIC_SEARCH_TIMEOUT_MS: 200,
    ...overrides,
  };
  return {
    getOrThrow: (k: string) => {
      if (!(k in values)) throw new Error(`missing ${k}`);
      return values[k];
    },
  } as unknown as ConfigService;
}

describe('EmbeddingService', () => {
  beforeEach(() => {
    mockEmbedQuery.mockReset();
    mockEmbedDocuments.mockReset();
  });

  it('returns a vector and non-degraded flag on success', async () => {
    mockEmbedQuery.mockResolvedValueOnce(fixtureVector('hello'));
    const svc = new EmbeddingService(buildConfig());

    const result = await svc.embed('hello');

    expect(result.degraded).toBe(false);
    expect(result.vector).not.toBeNull();
    expect(result.vector).toHaveLength(1024);
    expect(result.model).toBe('voyage-3.5');
  });

  it('degrades gracefully when the Voyage call throws', async () => {
    mockEmbedQuery.mockRejectedValueOnce(new Error('network down'));
    const svc = new EmbeddingService(buildConfig());

    const result = await svc.embed('hello');

    expect(result.degraded).toBe(true);
    expect(result.vector).toBeNull();
  });

  it('degrades when dimensions mismatch configured value', async () => {
    mockEmbedQuery.mockResolvedValueOnce(fixtureVector('short', 512));
    const svc = new EmbeddingService(buildConfig());

    const result = await svc.embed('hello');

    expect(result.degraded).toBe(true);
    expect(result.vector).toBeNull();
  });

  it('batches multiple texts in a single provider call', async () => {
    mockEmbedDocuments.mockResolvedValueOnce([
      fixtureVector('a'),
      fixtureVector('b'),
    ]);
    const svc = new EmbeddingService(buildConfig());

    const results = await svc.embedBatch(['a', 'b']);

    expect(mockEmbedDocuments).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(2);
    expect(results.every((r) => !r.degraded)).toBe(true);
  });

  it('returns empty array for empty batch without calling provider', async () => {
    const svc = new EmbeddingService(buildConfig());
    const results = await svc.embedBatch([]);
    expect(results).toEqual([]);
    expect(mockEmbedDocuments).not.toHaveBeenCalled();
  });
});
