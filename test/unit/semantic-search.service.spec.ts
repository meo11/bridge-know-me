import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ConfigService } from '@nestjs/config';
import { SemanticSearchService } from '../../src/memory/services/semantic-search.service';
import { DatabaseService } from '../../src/common/database.service';
import { EmbeddingService } from '../../src/embeddings/services/embedding.service';
import { fixtureVector } from '../fixtures/fixtures';

function buildConfig(): ConfigService {
  const v: Record<string, unknown> = {
    SEMANTIC_SEARCH_TOP_K: 5,
    RECENCY_FALLBACK_LIMIT: 10,
  };
  return { getOrThrow: (k: string) => v[k] } as unknown as ConfigService;
}

describe('SemanticSearchService', () => {
  const mockQuery = vi.fn();
  const mockDb = {
    withUser: vi.fn((_uid: string, fn: (c: unknown) => Promise<unknown>) =>
      fn({ query: mockQuery }),
    ),
  } as unknown as DatabaseService;

  const mockEmbed = vi.fn();
  const mockEmbeddings = { embed: mockEmbed } as unknown as EmbeddingService;

  beforeEach(() => {
    mockQuery.mockReset();
    mockEmbed.mockReset();
    (mockDb.withUser as unknown as ReturnType<typeof vi.fn>).mockClear();
  });

  it('performs vector search and maps rows to results', async () => {
    mockEmbed.mockResolvedValueOnce({
      vector: fixtureVector('q'),
      degraded: false,
      model: 'voyage-3.5',
    });
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'id-1',
          content: 'past message',
          source: 'message',
          similarity: '0.89',
          created_at: new Date('2026-03-01'),
        },
      ],
    });

    const svc = new SemanticSearchService(mockDb, mockEmbeddings, buildConfig());
    const results = await svc.search('user-1', 'tell me about marcus');

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      id: 'id-1',
      content: 'past message',
      source: 'message',
      similarity: 0.89,
    });
    const calledSql = mockQuery.mock.calls[0][0] as string;
    expect(calledSql).toContain('embedding <=> $1::vector');
    expect(calledSql).toContain('ORDER BY embedding <=>');
  });

  it('applies source filter when sources option is passed', async () => {
    mockEmbed.mockResolvedValueOnce({
      vector: fixtureVector('q'),
      degraded: false,
      model: 'voyage-3.5',
    });
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const svc = new SemanticSearchService(mockDb, mockEmbeddings, buildConfig());
    await svc.search('user-1', 'q', { sources: ['document'] });

    const params = mockQuery.mock.calls[0][1] as unknown[];
    expect(params).toContainEqual(['document']);
  });

  it('falls back to recency ordering when embedding is degraded', async () => {
    mockEmbed.mockResolvedValueOnce({
      vector: null,
      degraded: true,
      model: 'voyage-3.5',
    });
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'id-recent',
          content: 'recent message',
          source: 'message',
          created_at: new Date('2026-04-01'),
        },
      ],
    });

    const svc = new SemanticSearchService(mockDb, mockEmbeddings, buildConfig());
    const results = await svc.search('user-1', 'anything');

    const calledSql = mockQuery.mock.calls[0][0] as string;
    expect(calledSql).toContain('ORDER BY created_at DESC');
    expect(results[0].similarity).toBe(0);
  });

  it('respects custom topK', async () => {
    mockEmbed.mockResolvedValueOnce({
      vector: fixtureVector('q'),
      degraded: false,
      model: 'voyage-3.5',
    });
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const svc = new SemanticSearchService(mockDb, mockEmbeddings, buildConfig());
    await svc.search('user-1', 'q', { topK: 12 });

    const params = mockQuery.mock.calls[0][1] as unknown[];
    expect(params[1]).toBe(12);
  });
});
