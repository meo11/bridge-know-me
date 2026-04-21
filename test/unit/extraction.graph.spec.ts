import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import { ConfigService } from '@nestjs/config';
import { ExtractionGraph } from '../../src/extraction/graph/extraction.graph';
import { EntityService } from '../../src/entities/services/entity.service';
import { SemanticSearchService } from '../../src/memory/services/semantic-search.service';
import { EmbeddingService } from '../../src/embeddings/services/embedding.service';
import { DatabaseService } from '../../src/common/database.service';
import { fixtureVector, MARCUS_EXTRACTION_RAW, MARCUS_CLASSIFIED } from '../fixtures/fixtures';

/**
 * Rather than mock ChatAnthropic (which is tightly coupled to
 * LangChain's Runnable.pipe machinery), we patch the graph's
 * own `extractionLlm.invoke` after construction and also
 * override the private `extractNode` / `classifyNode` binding
 * points indirectly by queueing responses on a shared stub.
 *
 * Simpler: we mock ChatAnthropic to return an object whose
 * `pipe()` returns a Runnable-like with our mocked invoke.
 */

const mockInvoke = vi.fn();

class FakeRunnable {
  async invoke(_args: unknown): Promise<AIMessage> {
    return mockInvoke();
  }
  pipe(_next: unknown): FakeRunnable {
    return this;
  }
}

vi.mock('@langchain/anthropic', () => ({
  ChatAnthropic: vi.fn().mockImplementation(() => new FakeRunnable()),
}));

function buildConfig(): ConfigService {
  const v: Record<string, unknown> = {
    ANTHROPIC_API_KEY: 'test',
    EXTRACTION_MODEL: 'claude-haiku-4-5',
  };
  return { getOrThrow: (k: string) => v[k] } as unknown as ConfigService;
}

describe('ExtractionGraph', () => {
  const upsertPerson = vi.fn();
  const findByName = vi.fn();
  const storeEmbedding = vi.fn();
  const embedBatch = vi.fn();
  const dbQuery = vi.fn();

  const entities = { upsertPerson, findByName } as unknown as EntityService;
  const search = { storeEmbedding } as unknown as SemanticSearchService;
  const embeddings = { embedBatch } as unknown as EmbeddingService;
  const db = {
    withUser: vi.fn((_u: string, fn: (c: unknown) => Promise<unknown>) =>
      fn({ query: dbQuery }),
    ),
  } as unknown as DatabaseService;

  beforeEach(() => {
    mockInvoke.mockReset();
    upsertPerson.mockReset();
    findByName.mockReset();
    storeEmbedding.mockReset();
    embedBatch.mockReset();
    dbQuery.mockReset();

    findByName.mockResolvedValue(null);
    upsertPerson.mockResolvedValue({
      id: 'person-1',
      name: 'Marcus',
      relationship: 'tech lead',
      facts: [],
      firstMentionedAt: new Date(),
      lastMentionedAt: new Date(),
    });
    embedBatch.mockResolvedValue([
      { vector: fixtureVector('m'), degraded: false, model: 'voyage-3.5' },
    ]);
    storeEmbedding.mockResolvedValue('embedding-1');
    dbQuery.mockResolvedValue({ rows: [] });
  });

  it('runs extract -> classify -> dedupe -> store and persists a person + memory', async () => {
    mockInvoke.mockResolvedValueOnce(
      new AIMessage({ content: JSON.stringify(MARCUS_EXTRACTION_RAW) }),
    );
    mockInvoke.mockResolvedValueOnce(
      new AIMessage({ content: JSON.stringify(MARCUS_CLASSIFIED) }),
    );

    const graph = new ExtractionGraph(buildConfig(), entities, search, embeddings, db);
    await graph.run({
      userId: 'user-1',
      text: 'Marcus shot down my proposal today',
      sourceType: 'message',
      messageId: 'msg-1',
    });

    expect(mockInvoke).toHaveBeenCalledTimes(2);
    expect(upsertPerson).toHaveBeenCalledOnce();
    const upsertArgs = upsertPerson.mock.calls[0][1] as {
      name: string;
      newFacts: Array<{ text: string; source: string; sentiment?: string }>;
    };
    expect(upsertArgs.name).toBe('Marcus');
    expect(upsertArgs.newFacts.length).toBeGreaterThan(0);
    expect(upsertArgs.newFacts[0].sentiment).toBe('negative');
    expect(upsertArgs.newFacts[0].source).toBe('conversation');

    expect(embedBatch).toHaveBeenCalledOnce();
    expect(storeEmbedding).toHaveBeenCalledOnce();

    const insertCall = dbQuery.mock.calls.find((c) =>
      (c[0] as string).includes('INSERT INTO memory_entries'),
    );
    expect(insertCall).toBeDefined();
  });

  it('filters out facts that already exist on the person (dedupe)', async () => {
    findByName.mockResolvedValueOnce({
      id: 'p',
      name: 'Marcus',
      relationship: 'tech lead',
      facts: [
        {
          text: 'Shut down my event-driven architecture proposal in a team meeting',
          source: 'conversation',
          first_seen: '2025-10-03',
        },
      ],
      firstMentionedAt: new Date(),
      lastMentionedAt: new Date(),
    });

    mockInvoke.mockResolvedValueOnce(
      new AIMessage({ content: JSON.stringify(MARCUS_EXTRACTION_RAW) }),
    );
    mockInvoke.mockResolvedValueOnce(
      new AIMessage({ content: JSON.stringify(MARCUS_CLASSIFIED) }),
    );

    const graph = new ExtractionGraph(buildConfig(), entities, search, embeddings, db);
    await graph.run({
      userId: 'user-1',
      text: 'Marcus again',
      sourceType: 'message',
      messageId: 'msg-2',
    });

    const upsertArgs = upsertPerson.mock.calls[0][1] as {
      newFacts: Array<{ text: string }>;
    };
    expect(upsertArgs.newFacts).toHaveLength(1);
    expect(upsertArgs.newFacts[0].text).toContain('Did not let me finish');
  });

  it('handles unparseable extraction JSON without throwing', async () => {
    mockInvoke.mockResolvedValueOnce(
      new AIMessage({ content: 'this is definitely not JSON' }),
    );

    const graph = new ExtractionGraph(buildConfig(), entities, search, embeddings, db);
    await graph.run({
      userId: 'user-1',
      text: 'whatever',
      sourceType: 'message',
      messageId: 'msg-3',
    });

    expect(upsertPerson).not.toHaveBeenCalled();
    expect(storeEmbedding).not.toHaveBeenCalled();
  });

  it('tags facts with source=document for document chunks', async () => {
    mockInvoke.mockResolvedValueOnce(
      new AIMessage({ content: JSON.stringify(MARCUS_EXTRACTION_RAW) }),
    );
    mockInvoke.mockResolvedValueOnce(
      new AIMessage({ content: JSON.stringify(MARCUS_CLASSIFIED) }),
    );

    const graph = new ExtractionGraph(buildConfig(), entities, search, embeddings, db);
    await graph.run({
      userId: 'user-1',
      text: 'chunk from journal',
      sourceType: 'document',
      messageId: null,
    });

    const upsertArgs = upsertPerson.mock.calls[0][1] as {
      newFacts: Array<{ source: string }>;
    };
    expect(upsertArgs.newFacts[0].source).toBe('document');
  });

  it('swallows node errors so chat flow is never broken', async () => {
    mockInvoke.mockRejectedValueOnce(new Error('llm exploded'));
    const graph = new ExtractionGraph(buildConfig(), entities, search, embeddings, db);

    await expect(
      graph.run({
        userId: 'user-1',
        text: 'x',
        sourceType: 'message',
        messageId: 'msg-x',
      }),
    ).resolves.toBeUndefined();
  });
});
