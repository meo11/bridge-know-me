import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AIMessageChunk } from '@langchain/core/messages';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ConfigService } from '@nestjs/config';
import {
  StreamService,
  StreamEvent,
  MESSAGE_PERSISTED_EVENT,
} from '../../src/chat/stream.service';
import { DatabaseService } from '../../src/common/database.service';
import { ContextAssemblyService } from '../../src/memory/services/context-assembly.service';

/**
 * The stream service builds its LangChain chain via
 *   chatSystemPrompt.pipe(this.chatLlm)
 * and then calls .stream() on the resulting Runnable.
 *
 * To mock this without wiring up the real LangChain Runnable
 * contract, we provide a FakeRunnable that:
 *   - returns itself from .pipe() so the chain resolves
 *   - yields queued tokens from .stream()
 *
 * This matches how LangChain's RunnableSequence behaves and
 * lets us assert on what the service actually emits.
 */

const streamQueue: string[][] = [];

async function* streamTokens(tokens: string[]): AsyncGenerator<AIMessageChunk> {
  for (const t of tokens) yield new AIMessageChunk({ content: t });
}

class FakeRunnable {
  pipe(_next: unknown): FakeRunnable {
    return this;
  }
  async stream(_args: unknown): Promise<AsyncGenerator<AIMessageChunk>> {
    const tokens = streamQueue.shift() ?? [];
    return streamTokens(tokens);
  }
}

vi.mock('@langchain/anthropic', () => ({
  ChatAnthropic: vi.fn().mockImplementation(() => new FakeRunnable()),
}));

function buildConfig(): ConfigService {
  const v: Record<string, unknown> = {
    ANTHROPIC_API_KEY: 'test',
    CHAT_MODEL: 'claude-sonnet-4-5',
  };
  return { getOrThrow: (k: string) => v[k] } as unknown as ConfigService;
}

describe('StreamService', () => {
  const dbQuery = vi.fn();
  const db = {
    withUser: vi.fn((_u: string, fn: (c: unknown) => Promise<unknown>) =>
      fn({ query: dbQuery }),
    ),
  } as unknown as DatabaseService;

  const assemble = vi.fn().mockResolvedValue({
    memoryContext: '(no memories)',
    peopleContext: '(no people)',
    rawMemories: [],
    rawPeople: [],
  });
  const context = { assemble } as unknown as ContextAssemblyService;

  const emitter = new EventEmitter2();
  const emitSpy = vi.spyOn(emitter, 'emit');

  beforeEach(() => {
    streamQueue.length = 0;
    dbQuery.mockReset();
    emitSpy.mockClear();
    (db.withUser as unknown as ReturnType<typeof vi.fn>).mockClear();
    assemble.mockClear();

    dbQuery.mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO conversation_messages')) {
        return Promise.resolve({
          rows: [{ id: 'msg-' + Math.random().toString(36).slice(2) }],
        });
      }
      return Promise.resolve({ rows: [] });
    });
  });

  it('streams tokens, persists both turns, and emits message.persisted', async () => {
    streamQueue.push(['Hello', ' world', '!']);

    const svc = new StreamService(buildConfig(), db, context, emitter);
    const events: StreamEvent[] = [];

    await svc.streamResponse(
      {
        userId: 'user-1',
        conversationId: 'conv-1',
        requestId: 'req-1',
        content: 'hi',
      },
      (e) => events.push(e),
    );

    const chunks = events.filter((e) => e.type === 'chunk');
    const completes = events.filter((e) => e.type === 'complete');
    expect(chunks.map((c) => (c as { content: string }).content)).toEqual([
      'Hello',
      ' world',
      '!',
    ]);
    expect(completes).toHaveLength(1);
    expect((completes[0] as { fullContent: string }).fullContent).toBe('Hello world!');

    expect(assemble).toHaveBeenCalledWith('user-1', 'hi');

    const extractionEmit = emitSpy.mock.calls.find(
      (c) => c[0] === MESSAGE_PERSISTED_EVENT,
    );
    expect(extractionEmit).toBeDefined();
    const evt = extractionEmit?.[1] as { text: string; sourceType: string };
    expect(evt.text).toBe('hi');
    expect(evt.sourceType).toBe('message');

    const inserts = dbQuery.mock.calls.filter((c) =>
      (c[0] as string).includes('INSERT INTO conversation_messages'),
    );
    expect(inserts).toHaveLength(2);
  });

  it('scopes all DB writes to the correct user (RLS enforcement)', async () => {
    streamQueue.push(['ok']);
    const svc = new StreamService(buildConfig(), db, context, emitter);
    await svc.streamResponse(
      {
        userId: 'user-42',
        conversationId: 'conv-1',
        requestId: 'req-2',
        content: 'hi',
      },
      () => undefined,
    );
    const calls = (db.withUser as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.every((c) => c[0] === 'user-42')).toBe(true);
  });

  it('handles empty-chunk content gracefully', async () => {
    streamQueue.push(['', 'hello', '', ' there']);
    const svc = new StreamService(buildConfig(), db, context, emitter);
    const events: StreamEvent[] = [];
    await svc.streamResponse(
      {
        userId: 'user-1',
        conversationId: 'conv-1',
        requestId: 'req-3',
        content: 'hi',
      },
      (e) => events.push(e),
    );
    const chunks = events.filter((e) => e.type === 'chunk');
    expect(chunks.map((c) => (c as { content: string }).content)).toEqual([
      'hello',
      ' there',
    ]);
  });
});
