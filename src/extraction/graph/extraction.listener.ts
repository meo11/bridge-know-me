import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { EmbeddingService } from '../../embeddings/services/embedding.service';
import { SemanticSearchService } from '../../memory/services/semantic-search.service';
import { ExtractionGraph } from '../graph/extraction.graph';
import {
  MESSAGE_PERSISTED_EVENT,
  MessagePersistedEvent,
} from '../../chat/stream.service';

/**
 * Subscribes to the persisted-message event and runs two things:
 *   1. Embed the raw text + store it in message_embeddings so
 *      semantic search can retrieve the turn later.
 *   2. Run the LangGraph extraction pipeline.
 *
 * Runs asynchronously; does not block the WebSocket stream.
 */
@Injectable()
export class ExtractionListener {
  private readonly logger = new Logger(ExtractionListener.name);

  constructor(
    private readonly embeddings: EmbeddingService,
    private readonly search: SemanticSearchService,
    private readonly graph: ExtractionGraph,
  ) {}

  @OnEvent(MESSAGE_PERSISTED_EVENT, { async: true })
  async onMessagePersisted(event: MessagePersistedEvent): Promise<void> {
    // 1. Embed + store the raw text for semantic retrieval.
    try {
      const embedding = await this.embeddings.embed(event.text);
      if (!embedding.degraded && embedding.vector) {
        await this.search.storeEmbedding(
          event.userId,
          event.text,
          embedding.vector,
          event.sourceType,
          event.messageId,
          { source_type: event.sourceType },
        );
      }
    } catch (err) {
      this.logger.error(
        `Failed to embed/store message ${event.messageId}: ${(err as Error).message}`,
      );
    }

    // 2. Run the extraction graph. It handles its own errors internally.
    await this.graph.run({
      userId: event.userId,
      text: event.text,
      sourceType: event.sourceType,
      messageId: event.messageId,
    });
  }
}
