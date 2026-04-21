import { vi } from 'vitest';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ConfigService } from '@nestjs/config';
import { AIMessage, AIMessageChunk } from '@langchain/core/messages';
import { DatabaseService } from '../../src/common/database.service';
import { EmbeddingService } from '../../src/embeddings/services/embedding.service';
import { SemanticSearchService } from '../../src/memory/services/semantic-search.service';
import { EntityService } from '../../src/entities/services/entity.service';
import { ContextAssemblyService } from '../../src/memory/services/context-assembly.service';
import { ExtractionGraph } from '../../src/extraction/graph/extraction.graph';
import { ExtractionListener } from '../../src/extraction/graph/extraction.listener';
import { StreamService } from '../../src/chat/stream.service';
import { DocumentService } from '../../src/documents/services/document.service';
import { InMemoryStore, makeFakeClient } from './in-memory-store';
import { fixtureVector } from '../fixtures/fixtures';

/**
 * Shared queues the FakeRunnable pulls from. The harness surfaces
 * these as `extractionResponses` and `chatResponses` so tests can
 * prime whichever responses they need before calling services.
 *
 * One FakeRunnable class serves both chat (stream) and extraction
 * (invoke) paths — the class supports both .stream() and .invoke()
 * and picks from the right queue based on which was called.
 */
const extractionResponses: AIMessage[] = [];
const chatResponses: string[][] = [];

async function* streamTokens(tokens: string[]): AsyncGenerator<AIMessageChunk> {
  for (const t of tokens) yield new AIMessageChunk({ content: t });
}

class FakeRunnable {
  pipe(_next: unknown): FakeRunnable {
    return this;
  }
  async invoke(_args: unknown): Promise<AIMessage> {
    const next = extractionResponses.shift();
    if (!next) throw new Error('No mocked extraction response queued');
    return next;
  }
  async stream(_args: unknown): Promise<AsyncGenerator<AIMessageChunk>> {
    const next = chatResponses.shift() ?? ['(no mocked response)'];
    return streamTokens(next);
  }
}

vi.mock('@langchain/anthropic', () => ({
  ChatAnthropic: vi.fn().mockImplementation(() => new FakeRunnable()),
}));

export interface Harness {
  store: InMemoryStore;
  events: EventEmitter2;
  stream: StreamService;
  docs: DocumentService;
  entities: EntityService;
  search: SemanticSearchService;
  context: ContextAssemblyService;
  graph: ExtractionGraph;
  chatResponses: string[][];
  extractionResponses: AIMessage[];
  waitForExtraction: () => Promise<void>;
}

function configOf(v: Record<string, unknown>): ConfigService {
  return { getOrThrow: (k: string) => v[k] } as unknown as ConfigService;
}

export function buildHarness(): Harness {
  // Reset queues — important because vi.mock hoists the class
  // singleton across tests in the same worker.
  extractionResponses.length = 0;
  chatResponses.length = 0;

  const store = new InMemoryStore();
  const currentUser = { value: '' };

  const db: DatabaseService = {
    withUser: async <T>(
      userId: string,
      fn: (c: ReturnType<typeof makeFakeClient>) => Promise<T>,
    ): Promise<T> => {
      currentUser.value = userId;
      const client = makeFakeClient(store, currentUser);
      return fn(client);
    },
  } as unknown as DatabaseService;

  const embeddings = {
    embed: vi.fn(async (text: string) => ({
      vector: fixtureVector(text),
      degraded: false,
      model: 'voyage-3.5',
    })),
    embedBatch: vi.fn(async (texts: string[]) =>
      texts.map((t) => ({
        vector: fixtureVector(t),
        degraded: false,
        model: 'voyage-3.5',
      })),
    ),
  } as unknown as EmbeddingService;

  const search = new SemanticSearchService(
    db,
    embeddings,
    configOf({ SEMANTIC_SEARCH_TOP_K: 5, RECENCY_FALLBACK_LIMIT: 10 }),
  );
  const entities = new EntityService(db);
  const context = new ContextAssemblyService(search, entities);

  const events = new EventEmitter2();

  const stream = new StreamService(
    configOf({ ANTHROPIC_API_KEY: 'x', CHAT_MODEL: 'y' }),
    db,
    context,
    events,
  );

  const graph = new ExtractionGraph(
    configOf({ ANTHROPIC_API_KEY: 'x', EXTRACTION_MODEL: 'y' }),
    entities,
    search,
    embeddings,
    db,
  );

  const listener = new ExtractionListener(embeddings, search, graph);
  const inFlight: Promise<void>[] = [];
  const originalOn = listener.onMessagePersisted.bind(listener);
  const wrapped = (evt: Parameters<typeof originalOn>[0]) => {
    const p = originalOn(evt);
    inFlight.push(p);
    return p;
  };
  events.on('message.persisted', wrapped);

  const docs = new DocumentService(
    configOf({ DOCUMENT_CHUNK_SIZE: 500, DOCUMENT_CHUNK_OVERLAP: 50 }),
    db,
    events,
  );

  return {
    store,
    events,
    stream,
    docs,
    entities,
    search,
    context,
    graph,
    chatResponses,
    extractionResponses,
    waitForExtraction: async () => {
      while (inFlight.length > 0) {
        const pending = inFlight.splice(0);
        await Promise.all(pending);
      }
    },
  };
}
