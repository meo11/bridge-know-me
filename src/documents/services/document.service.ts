import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DatabaseService } from '../../common/database.service';
import {
  MESSAGE_PERSISTED_EVENT,
  MessagePersistedEvent,
} from '../../chat/stream.service';

export interface DocumentUploadResult {
  conversationId: string;
  chunkCount: number;
  summaryMessageId: string;
}

@Injectable()
export class DocumentService {
  private readonly logger = new Logger(DocumentService.name);
  private readonly chunkSize: number;
  private readonly chunkOverlap: number;

  constructor(
    config: ConfigService,
    private readonly db: DatabaseService,
    private readonly events: EventEmitter2,
  ) {
    this.chunkSize = config.getOrThrow<number>('DOCUMENT_CHUNK_SIZE');
    this.chunkOverlap = config.getOrThrow<number>('DOCUMENT_CHUNK_OVERLAP');
  }

  /**
   * Chunk + fire an extraction event per chunk. The summary message
   * placeholder is persisted here; the gateway/controller replaces
   * its content after upload processing is visible to the user.
   */
  async processUpload(
    userId: string,
    conversationId: string,
    filename: string,
    content: string,
  ): Promise<DocumentUploadResult> {
    const chunks = this.chunk(content);
    this.logger.log(
      `Processing upload "${filename}" for user ${userId}: ${chunks.length} chunks`,
    );

    // Persist a "system" placeholder message that the summary
    // response will replace in the transcript. This keeps the
    // document upload visible in conversation history.
    const summaryId = await this.db.withUser(userId, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO conversation_messages
           (conversation_id, user_id, role, content, metadata)
         VALUES ($1, $2, 'system', $3, $4::jsonb)
         RETURNING id`,
        [
          conversationId,
          userId,
          `(document uploaded: ${filename})`,
          JSON.stringify({ kind: 'document_upload', filename, chunk_count: chunks.length }),
        ],
      );
      return rows[0].id;
    });

    // Fire one extraction event per chunk — the listener embeds + extracts.
    for (const chunk of chunks) {
      this.events.emit(MESSAGE_PERSISTED_EVENT, {
        userId,
        text: chunk,
        sourceType: 'document',
        messageId: null,
      } satisfies MessagePersistedEvent);
    }

    return {
      conversationId,
      chunkCount: chunks.length,
      summaryMessageId: summaryId,
    };
  }

  /**
   * Paragraph-first chunking with a soft size cap. If a paragraph
   * exceeds `chunkSize`, it's split on sentence boundaries with
   * `chunkOverlap` characters of overlap between consecutive chunks.
   */
  chunk(text: string): string[] {
    const normalized = text.replace(/\r\n/g, '\n').trim();
    if (normalized.length === 0) return [];

    const paragraphs = normalized
      .split(/\n\s*\n+/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);

    const chunks: string[] = [];
    let buffer = '';

    const flush = () => {
      if (buffer.trim().length > 0) {
        chunks.push(buffer.trim());
      }
      buffer = '';
    };

    for (const paragraph of paragraphs) {
      if (paragraph.length > this.chunkSize) {
        flush();
        chunks.push(...this.splitLong(paragraph));
        continue;
      }
      if (buffer.length + paragraph.length + 2 > this.chunkSize) {
        flush();
      }
      buffer = buffer.length > 0 ? `${buffer}\n\n${paragraph}` : paragraph;
    }
    flush();

    return chunks;
  }

  private splitLong(text: string): string[] {
    const sentences = text.match(/[^.!?]+[.!?]+\s*|[^.!?]+$/g) ?? [text];
    const chunks: string[] = [];
    let buffer = '';
    for (const s of sentences) {
      if (buffer.length + s.length > this.chunkSize && buffer.length > 0) {
        chunks.push(buffer.trim());
        // Start next chunk with overlap from the tail of the previous one.
        buffer = buffer.slice(-this.chunkOverlap) + s;
      } else {
        buffer += s;
      }
    }
    if (buffer.trim().length > 0) chunks.push(buffer.trim());
    return chunks;
  }
}
