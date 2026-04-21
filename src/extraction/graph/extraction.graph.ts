import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChatAnthropic } from '@langchain/anthropic';
import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { AIMessage } from '@langchain/core/messages';
import { EntityService, PersonFact } from '../../entities/services/entity.service';
import { SemanticSearchService } from '../../memory/services/semantic-search.service';
import { EmbeddingService } from '../../embeddings/services/embedding.service';
import { DatabaseService } from '../../common/database.service';
import { extractionPrompt } from '../prompts/extraction.prompt';
import { classificationPrompt } from '../prompts/classification.prompt';

export type MemoryCategory = 'fact' | 'preference' | 'relationship' | 'emotion';
export type Sentiment = 'positive' | 'negative' | 'neutral';
export type Importance = 'low' | 'medium' | 'high';

export interface RawExtraction {
  people: Array<{
    name: string;
    relationship: string | null;
    facts: string[];
  }>;
  memories: Array<{
    content: string;
    category: MemoryCategory;
    person_name: string | null;
  }>;
  emotional_tone: string;
  topics: string[];
}

export interface ClassifiedMemory {
  content: string;
  category: MemoryCategory;
  sentiment: Sentiment;
  importance: Importance;
  person_name: string | null;
}

export interface ExtractionInput {
  userId: string;
  text: string;
  sourceType: 'message' | 'document';
  messageId: string | null;
}

/**
 * Graph state. Each node reads and writes specific fields.
 * Using LangGraph's Annotation API gives us type-safe channels.
 */
const GraphState = Annotation.Root({
  userId: Annotation<string>,
  text: Annotation<string>,
  sourceType: Annotation<'message' | 'document'>,
  messageId: Annotation<string | null>,
  raw: Annotation<RawExtraction | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  classified: Annotation<ClassifiedMemory[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  dedupedPeople: Annotation<
    Array<{ name: string; relationship: string | null; newFacts: PersonFact[] }>
  >({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  storedPersonIds: Annotation<string[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
});

type State = typeof GraphState.State;

@Injectable()
export class ExtractionGraph {
  private readonly logger = new Logger(ExtractionGraph.name);
  private readonly extractionLlm: ChatAnthropic;
  private readonly compiled: ReturnType<typeof this.build>;

  constructor(
    config: ConfigService,
    private readonly entities: EntityService,
    private readonly search: SemanticSearchService,
    private readonly embeddings: EmbeddingService,
    private readonly db: DatabaseService,
  ) {
    this.extractionLlm = new ChatAnthropic({
      apiKey: config.getOrThrow<string>('ANTHROPIC_API_KEY'),
      model: config.getOrThrow<string>('EXTRACTION_MODEL'),
      temperature: 0,
      maxTokens: 2048,
    });
    this.compiled = this.build();
  }

  async run(input: ExtractionInput): Promise<void> {
    try {
      await this.compiled.invoke({
        userId: input.userId,
        text: input.text,
        sourceType: input.sourceType,
        messageId: input.messageId,
      });
    } catch (err) {
      // Extraction failures should never break the chat flow — log and move on.
      this.logger.error(
        `Extraction pipeline failed for user ${input.userId}: ${(err as Error).message}`,
        (err as Error).stack,
      );
    }
  }

  // ----- graph construction -----

  private build() {
    const graph = new StateGraph(GraphState)
      .addNode('extract', this.extractNode.bind(this))
      .addNode('classify', this.classifyNode.bind(this))
      .addNode('dedupe', this.dedupeNode.bind(this))
      .addNode('store', this.storeNode.bind(this))
      .addEdge(START, 'extract')
      .addEdge('extract', 'classify')
      .addEdge('classify', 'dedupe')
      .addEdge('dedupe', 'store')
      .addEdge('store', END);
    return graph.compile();
  }

  // ----- nodes -----

  /** Node 1: call the LLM, parse JSON extraction. */
  private async extractNode(state: State): Promise<Partial<State>> {
    const chain = extractionPrompt.pipe(this.extractionLlm);
    const response = await chain.invoke({ text: state.text });
    const raw = this.parseRawExtraction(response);
    return { raw };
  }

  /**
   * Node 2: refine memory classification + sentiment + importance.
   * Skipped (pass-through) if extraction produced no memories.
   */
  private async classifyNode(state: State): Promise<Partial<State>> {
    const memories = state.raw?.memories ?? [];
    if (memories.length === 0) {
      return { classified: [] };
    }

    const chain = classificationPrompt.pipe(this.extractionLlm);
    const response = await chain.invoke({
      memories_json: JSON.stringify(memories, null, 2),
    });
    const classified = this.parseClassified(response, memories.length);
    return { classified };
  }

  /**
   * Node 3: for each extracted person, look up the existing row
   * (if any) so we can compute the delta of NEW facts only. This
   * prevents duplicate-looking rows in the timeline of facts.
   */
  private async dedupeNode(state: State): Promise<Partial<State>> {
    const people = state.raw?.people ?? [];
    const now = new Date().toISOString();
    const factSource: PersonFact['source'] =
      state.sourceType === 'document' ? 'document' : 'conversation';

    // Build a sentiment lookup keyed by person name (lowercased).
    const sentimentByPerson = new Map<string, Sentiment>();
    for (const m of state.classified) {
      if (m.person_name) {
        sentimentByPerson.set(m.person_name.toLowerCase(), m.sentiment);
      }
    }

    const deduped: Array<{
      name: string;
      relationship: string | null;
      newFacts: PersonFact[];
    }> = [];

    for (const p of people) {
      if (!p.name || p.name.trim().length === 0) continue;
      const existing = await this.entities.findByName(state.userId, p.name);
      const existingTexts = new Set(
        (existing?.facts ?? []).map((f) => f.text.trim().toLowerCase()),
      );
      const sentiment = sentimentByPerson.get(p.name.toLowerCase());

      const newFacts: PersonFact[] = p.facts
        .filter(
          (f) =>
            typeof f === 'string' &&
            f.trim().length > 0 &&
            !existingTexts.has(f.trim().toLowerCase()),
        )
        .map((text) => ({
          text: text.trim(),
          source: factSource,
          first_seen: now,
          ...(sentiment ? { sentiment } : {}),
        }));

      deduped.push({
        name: p.name.trim(),
        relationship: p.relationship,
        newFacts,
      });
    }

    return { dedupedPeople: deduped };
  }

  /**
   * Node 4: persist to `people` and `memory_entries`, plus
   * embed each memory so it shows up in semantic search.
   */
  private async storeNode(state: State): Promise<Partial<State>> {
    const storedIds: string[] = [];
    const personIdByName = new Map<string, string>();

    // Upsert people first so memories can reference their ids.
    for (const p of state.dedupedPeople) {
      const person = await this.entities.upsertPerson(state.userId, {
        name: p.name,
        relationship: p.relationship,
        newFacts: p.newFacts,
      });
      storedIds.push(person.id);
      personIdByName.set(p.name.toLowerCase(), person.id);
    }

    // Embed + store each memory entry.
    if (state.classified.length > 0) {
      const texts = state.classified.map((m) => m.content);
      const embeddings = await this.embeddings.embedBatch(texts);

      for (let i = 0; i < state.classified.length; i++) {
        const memory = state.classified[i];
        const embedding = embeddings[i];
        const personId = memory.person_name
          ? personIdByName.get(memory.person_name.toLowerCase()) ?? null
          : null;

        let embeddingId: string | null = null;
        if (!embedding.degraded && embedding.vector) {
          embeddingId = await this.search.storeEmbedding(
            state.userId,
            memory.content,
            embedding.vector,
            'memory',
            null,
            {
              category: memory.category,
              sentiment: memory.sentiment,
              importance: memory.importance,
              source_type: state.sourceType,
            },
          );
        }

        await this.db.withUser(state.userId, async (client) => {
          await client.query(
            `INSERT INTO memory_entries
               (user_id, content, category, entity_id, embedding_id, metadata)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [
              state.userId,
              memory.content,
              memory.category,
              personId,
              embeddingId,
              JSON.stringify({
                sentiment: memory.sentiment,
                importance: memory.importance,
                source_type: state.sourceType,
              }),
            ],
          );
        });
      }
    }

    return { storedPersonIds: storedIds };
  }

  // ----- parsing -----

  private parseRawExtraction(response: AIMessage): RawExtraction {
    const text = this.asString(response.content);
    const parsed = this.safeJsonParse(text);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !('people' in parsed) ||
      !('memories' in parsed)
    ) {
      this.logger.warn('Extraction LLM returned unparseable JSON; skipping extraction');
      return {
        people: [],
        memories: [],
        emotional_tone: 'neutral',
        topics: [],
      };
    }
    const obj = parsed as Record<string, unknown>;
    return {
      people: Array.isArray(obj.people)
        ? (obj.people as RawExtraction['people']).filter((p) => typeof p?.name === 'string')
        : [],
      memories: Array.isArray(obj.memories)
        ? (obj.memories as RawExtraction['memories']).filter(
            (m) => typeof m?.content === 'string',
          )
        : [],
      emotional_tone: typeof obj.emotional_tone === 'string' ? obj.emotional_tone : 'neutral',
      topics: Array.isArray(obj.topics) ? (obj.topics as string[]) : [],
    };
  }

  private parseClassified(response: AIMessage, expectedLength: number): ClassifiedMemory[] {
    const text = this.asString(response.content);
    const parsed = this.safeJsonParse(text);
    if (!Array.isArray(parsed) || parsed.length !== expectedLength) {
      this.logger.warn(
        `Classification length mismatch (expected ${expectedLength}, got ${Array.isArray(parsed) ? parsed.length : 'non-array'}); using fallback`,
      );
      // Fallback: keep the extraction as-is with neutral defaults.
      return [];
    }
    const valid: ClassifiedMemory[] = [];
    for (const item of parsed as unknown[]) {
      if (typeof item !== 'object' || item === null) continue;
      const m = item as Record<string, unknown>;
      if (typeof m.content !== 'string') continue;
      valid.push({
        content: m.content,
        category: this.coerceCategory(m.category),
        sentiment: this.coerceSentiment(m.sentiment),
        importance: this.coerceImportance(m.importance),
        person_name: typeof m.person_name === 'string' ? m.person_name : null,
      });
    }
    return valid;
  }

  private asString(content: AIMessage['content']): string {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    return content
      .map((c) => (typeof c === 'string' ? c : 'text' in c ? c.text : ''))
      .join('');
  }

  private safeJsonParse(text: string): unknown {
    // Strip accidental markdown fences the model sometimes adds.
    const stripped = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '');
    try {
      return JSON.parse(stripped);
    } catch {
      return null;
    }
  }

  private coerceCategory(v: unknown): MemoryCategory {
    return v === 'preference' || v === 'relationship' || v === 'emotion' ? v : 'fact';
  }

  private coerceSentiment(v: unknown): Sentiment {
    return v === 'positive' || v === 'negative' ? v : 'neutral';
  }

  private coerceImportance(v: unknown): Importance {
    return v === 'high' || v === 'medium' ? v : 'low';
  }
}
