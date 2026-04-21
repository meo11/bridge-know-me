import { describe, it, expect, beforeEach } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import { buildHarness, Harness } from './harness';

describe('Integration: document upload flow', () => {
  let h: Harness;
  const userId = '33333333-3333-3333-3333-333333333333';
  const conversationId = '44444444-4444-4444-4444-444444444444';

  beforeEach(() => {
    h = buildHarness();
    h.store.conversations.push({
      id: conversationId,
      user_id: userId,
      title: null,
      created_at: new Date(),
      updated_at: new Date(),
    });
  });

  it('chunks a document, embeds each chunk, extracts people, and makes chunks retrievable via semantic search', async () => {
    // Note: paragraphs joined with BLANK LINES (\n\n) so the
    // chunker recognises the paragraph boundary.
    const twoParagraphDoc = [
      'October 3, 2025. Started my new job at Meridian Tech three weeks ago. My tech lead Marcus shot down my architecture proposal in front of the whole team today.',
      'November 17, 2025. Something shifted with Marcus. He pulled me into a one-on-one and said we would revisit the proposal in January.',
    ].join('\n\n');

    // Chunk 1: Marcus (negative)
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
              content: 'Marcus shut down my proposal',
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
            content: 'Marcus shut down my proposal',
            category: 'relationship',
            sentiment: 'negative',
            importance: 'high',
            person_name: 'Marcus',
          },
        ]),
      }),
    );
    // Chunk 2: Marcus (positive)
    h.extractionResponses.push(
      new AIMessage({
        content: JSON.stringify({
          people: [
            {
              name: 'Marcus',
              relationship: 'tech lead',
              facts: ['Said we would revisit the proposal in January'],
            },
          ],
          memories: [
            {
              content: 'Marcus said we would revisit the proposal in January',
              category: 'relationship',
              person_name: 'Marcus',
            },
          ],
          emotional_tone: 'hopeful',
          topics: ['work'],
        }),
      }),
    );
    h.extractionResponses.push(
      new AIMessage({
        content: JSON.stringify([
          {
            content: 'Marcus said we would revisit the proposal in January',
            category: 'relationship',
            sentiment: 'positive',
            importance: 'high',
            person_name: 'Marcus',
          },
        ]),
      }),
    );

    const result = await h.docs.processUpload(
      userId,
      conversationId,
      'journal.txt',
      twoParagraphDoc,
    );
    await h.waitForExtraction();

    expect(result.chunkCount).toBeGreaterThanOrEqual(2);

    const documentEmbeddings = h.store.embeddings.filter((e) => e.source === 'document');
    expect(documentEmbeddings.length).toBeGreaterThanOrEqual(2);

    expect(h.store.people).toHaveLength(1);
    const marcus = h.store.people[0];
    const marcusFacts = marcus.facts as Array<{
      text: string;
      sentiment?: string;
      source: string;
    }>;
    expect(marcusFacts).toHaveLength(2);
    expect(marcusFacts.map((f) => f.sentiment).sort()).toEqual(['negative', 'positive']);
    expect(marcusFacts.every((f) => f.source === 'document')).toBe(true);

    const queryText = documentEmbeddings[0].content;
    const results = await h.search.search(userId, queryText);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].source).toBe('document');
    expect(results[0].content).toBe(queryText);
  });
});
