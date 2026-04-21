import { describe, it, expect, beforeEach } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import { buildHarness, Harness } from './harness';

/**
 * E2E message flow:
 *   1. User sends a message mentioning "Marcus"
 *   2. Message is persisted + embedded
 *   3. Extraction graph creates a Person("Marcus") with facts
 *   4. User sends a follow-up question
 *   5. Context assembly surfaces the Marcus facts into the prompt
 */
describe('Integration: end-to-end message flow', () => {
  let h: Harness;
  const userId = '11111111-1111-1111-1111-111111111111';
  const conversationId = '22222222-2222-2222-2222-222222222222';

  beforeEach(() => {
    h = buildHarness();
  });

  it('persists → embeds → extracts → recalls entity facts on follow-up', async () => {
    // Seed a conversation row
    h.store.conversations.push({
      id: conversationId,
      user_id: userId,
      title: null,
      created_at: new Date(),
      updated_at: new Date(),
    });

    // ----- Turn 1 -----
    // Queue the chat response and the extraction LLM responses
    h.chatResponses.push(['Understood — tell me more.']);
    h.extractionResponses.push(
      new AIMessage({
        content: JSON.stringify({
          people: [
            {
              name: 'Marcus',
              relationship: 'tech lead',
              facts: ['Shut down my architecture proposal'],
            },
          ],
          memories: [
            {
              content: 'Marcus shut down my architecture proposal',
              category: 'relationship',
              person_name: 'Marcus',
            },
          ],
          emotional_tone: 'frustrated',
          topics: ['work'],
        }),
      }),
    );
    h.extractionResponses.push(
      new AIMessage({
        content: JSON.stringify([
          {
            content: 'Marcus shut down my architecture proposal',
            category: 'relationship',
            sentiment: 'negative',
            importance: 'high',
            person_name: 'Marcus',
          },
        ]),
      }),
    );

    const events1: unknown[] = [];
    await h.stream.streamResponse(
      {
        userId,
        conversationId,
        requestId: 'req-1',
        content: 'Marcus shut down my architecture proposal today. So frustrating.',
      },
      (e) => events1.push(e),
    );
    await h.waitForExtraction();

    // Verify intermediate state
    expect(h.store.messages.filter((m) => m.role === 'user')).toHaveLength(1);
    expect(h.store.messages.filter((m) => m.role === 'assistant')).toHaveLength(1);
    expect(h.store.people).toHaveLength(1);
    expect(h.store.people[0].name).toBe('Marcus');
    const facts = h.store.people[0].facts as Array<{ text: string; sentiment?: string }>;
    expect(facts).toHaveLength(1);
    expect(facts[0].sentiment).toBe('negative');
    // Embedding of user message was stored (source='message')
    expect(h.store.embeddings.some((e) => e.source === 'message')).toBe(true);
    // Memory embedding (source='memory') was also stored
    expect(h.store.embeddings.some((e) => e.source === 'memory')).toBe(true);

    // ----- Turn 2 -----
    // Queue only a chat response this time — we're going to inspect
    // what context the prompt saw via the assembled context directly.
    h.chatResponses.push(['It sounds like that hurt.']);
    // The second turn will also trigger extraction; queue empty-ish responses.
    h.extractionResponses.push(
      new AIMessage({
        content: JSON.stringify({
          people: [],
          memories: [],
          emotional_tone: 'curious',
          topics: [],
        }),
      }),
    );

    await h.stream.streamResponse(
      {
        userId,
        conversationId,
        requestId: 'req-2',
        content: 'How do you think I should approach Marcus next time?',
      },
      () => undefined,
    );
    await h.waitForExtraction();

    // Context assembly should surface the Marcus fact via substring match
    const ctx = await h.context.assemble(
      userId,
      'How do you think I should approach Marcus next time?',
    );
    expect(ctx.rawPeople).toHaveLength(1);
    expect(ctx.rawPeople[0].name).toBe('Marcus');
    expect(ctx.peopleContext).toContain('Shut down my architecture proposal');
    expect(ctx.peopleContext).toContain('[negative]');
  });
});
