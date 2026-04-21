import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { ChatAnthropic } from "@langchain/anthropic";
import { DatabaseService } from "../common/database.service";
import { ContextAssemblyService } from "../memory/services/context-assembly.service";
import { chatSystemPrompt } from "../extraction/prompts/chat-system.prompt";

export interface StreamChunk {
  type: "chunk";
  requestId: string;
  content: string;
}

export interface StreamComplete {
  type: "complete";
  requestId: string;
  messageId: string;
  fullContent: string;
}

export type StreamEvent = StreamChunk | StreamComplete;

export interface StreamInput {
  userId: string;
  conversationId: string;
  requestId: string;
  content: string;
}

/**
 * Fired after any user message OR document chunk is persisted.
 * The ExtractionGraph subscribes to this and runs in the background
 * so the chat response stream is never blocked on extraction latency.
 */
export const MESSAGE_PERSISTED_EVENT = "message.persisted";

export interface MessagePersistedEvent {
  userId: string;
  text: string;
  sourceType: "message" | "document";
  messageId: string | null;
}

interface ConversationMessageRow {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  created_at: Date;
}

@Injectable()
export class StreamService {
  private readonly chatLlm: ChatAnthropic;

  constructor(
    config: ConfigService,
    private readonly db: DatabaseService,
    private readonly context: ContextAssemblyService,
    private readonly events: EventEmitter2
  ) {
    this.chatLlm = new ChatAnthropic({
      apiKey: config.getOrThrow<string>("ANTHROPIC_API_KEY"),
      model: config.getOrThrow<string>("CHAT_MODEL"),
      temperature: 0.6,
      streaming: true,
      maxTokens: 1024,
    });
  }

  /**
   * Persist the user's message, assemble context, stream the reply
   * via the provided emitter, persist the full response, and emit
   * the extraction event for both sides.
   */
  async streamResponse(
    input: StreamInput,
    emit: (event: StreamEvent) => void
  ): Promise<void> {
    // 1. Persist the user message.
    const userMessageId = await this.insertMessage(
      input.userId,
      input.conversationId,
      "user",
      input.content
    );

    // Kick off extraction for the user's message (fire-and-forget).
    this.events.emit(MESSAGE_PERSISTED_EVENT, {
      userId: input.userId,
      text: input.content,
      sourceType: "message",
      messageId: userMessageId,
    } satisfies MessagePersistedEvent);

    // 2. Gather context.
    const ctx = await this.context.assemble(input.userId, input.content);
    const history = await this.loadHistory(
      input.userId,
      input.conversationId,
      20
    );

    // 3. Build the prompt and stream.
    const chain = chatSystemPrompt.pipe(this.chatLlm);
    const stream = await chain.stream({
      memory_context: ctx.memoryContext,
      people_context: ctx.peopleContext,
      current_date: new Date().toISOString().slice(0, 10),
      history: history
        .filter((m) => m.id !== userMessageId && m.role !== "system") // current turn handled by {input}
        .map((m) => ({ role: m.role, content: m.content })),
      input: input.content,
    });

    let full = "";
    for await (const chunk of stream) {
      const piece = this.extractText(chunk.content);
      if (piece.length === 0) continue;
      full += piece;
      emit({ type: "chunk", requestId: input.requestId, content: piece });
    }

    // 4. Persist the assistant response.
    const assistantMessageId = await this.insertMessage(
      input.userId,
      input.conversationId,
      "assistant",
      full
    );

    // Assistant responses don't feed the extraction pipeline (they
    // describe the user, not the user's own knowledge), but we still
    // store an embedding so future turns can semantically retrieve
    // prior exchanges.

    emit({
      type: "complete",
      requestId: input.requestId,
      messageId: assistantMessageId,
      fullContent: full,
    });
  }

  private async insertMessage(
    userId: string,
    conversationId: string,
    role: "user" | "assistant" | "system",
    content: string
  ): Promise<string> {
    return this.db.withUser(userId, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO conversation_messages (conversation_id, user_id, role, content)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [conversationId, userId, role, content]
      );
      // Bump conversation updated_at so recency-sorted listings are correct.
      await client.query(
        `UPDATE conversations SET updated_at = NOW() WHERE id = $1`,
        [conversationId]
      );
      return rows[0].id;
    });
  }

  private async loadHistory(
    userId: string,
    conversationId: string,
    limit: number
  ): Promise<ConversationMessageRow[]> {
    return this.db.withUser(userId, async (client) => {
      const { rows } = await client.query<ConversationMessageRow>(
        `SELECT id, role, content, created_at
           FROM conversation_messages
          WHERE conversation_id = $1
          ORDER BY created_at DESC
          LIMIT $2`,
        [conversationId, limit]
      );
      return rows.reverse(); // chronological for the prompt
    });
  }

  private extractText(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((c) => {
          if (typeof c === "string") return c;
          if (typeof c === "object" && c !== null && "text" in c) {
            const t = (c as { text: unknown }).text;
            return typeof t === "string" ? t : "";
          }
          return "";
        })
        .join("");
    }
    return "";
  }
}
