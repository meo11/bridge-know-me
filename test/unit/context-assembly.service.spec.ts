import { describe, it, expect, vi } from 'vitest';
import { ContextAssemblyService } from '../../src/memory/services/context-assembly.service';
import {
  SemanticSearchService,
  SemanticSearchResult,
} from '../../src/memory/services/semantic-search.service';
import { EntityService, Person } from '../../src/entities/services/entity.service';

function buildSearch(results: SemanticSearchResult[]): SemanticSearchService {
  return { search: vi.fn().mockResolvedValue(results) } as unknown as SemanticSearchService;
}
function buildEntities(people: Person[]): EntityService {
  return { findMentioned: vi.fn().mockResolvedValue(people) } as unknown as EntityService;
}

describe('ContextAssemblyService', () => {
  it('returns placeholder text when there are no memories or people', async () => {
    const svc = new ContextAssemblyService(buildSearch([]), buildEntities([]));
    const ctx = await svc.assemble('user-1', 'hi');
    expect(ctx.memoryContext).toContain('no relevant memories');
    expect(ctx.peopleContext).toContain('no known people');
  });

  it('labels memory sources differently for message vs document vs memory', async () => {
    const svc = new ContextAssemblyService(
      buildSearch([
        {
          id: '1',
          content: 'past chat message',
          source: 'message',
          similarity: 0.9,
          createdAt: new Date(),
        },
        {
          id: '2',
          content: 'journal excerpt',
          source: 'document',
          similarity: 0.8,
          createdAt: new Date(),
        },
        {
          id: '3',
          content: 'extracted fact',
          source: 'memory',
          similarity: 0.7,
          createdAt: new Date(),
        },
      ]),
      buildEntities([]),
    );
    const ctx = await svc.assemble('user-1', 'tell me about marcus');
    expect(ctx.memoryContext).toContain('from our past conversation');
    expect(ctx.memoryContext).toContain('from a document you uploaded');
    expect(ctx.memoryContext).toContain('a fact I previously extracted');
  });

  it('orders person facts chronologically by first_seen', async () => {
    const person: Person = {
      id: 'p',
      name: 'Marcus',
      relationship: 'tech lead',
      facts: [
        { text: 'Became a mentor', source: 'document', first_seen: '2025-12-09', sentiment: 'positive' },
        { text: 'Shut down my proposal', source: 'document', first_seen: '2025-10-03', sentiment: 'negative' },
        { text: 'Approved the migration', source: 'document', first_seen: '2025-11-17', sentiment: 'positive' },
      ],
      firstMentionedAt: new Date('2025-10-03'),
      lastMentionedAt: new Date('2025-12-09'),
    };
    const svc = new ContextAssemblyService(buildSearch([]), buildEntities([person]));
    const ctx = await svc.assemble('user-1', 'tell me about Marcus');

    const proposalIdx = ctx.peopleContext.indexOf('Shut down my proposal');
    const migrationIdx = ctx.peopleContext.indexOf('Approved the migration');
    const mentorIdx = ctx.peopleContext.indexOf('Became a mentor');

    expect(proposalIdx).toBeGreaterThan(-1);
    expect(proposalIdx).toBeLessThan(migrationIdx);
    expect(migrationIdx).toBeLessThan(mentorIdx);
    // Sentiment tags surface in the formatted output
    expect(ctx.peopleContext).toContain('[negative]');
    expect(ctx.peopleContext).toContain('[positive]');
  });

  it('includes the relationship label in the person header when present', async () => {
    const person: Person = {
      id: 'p',
      name: 'Sophie',
      relationship: 'girlfriend',
      facts: [],
      firstMentionedAt: new Date(),
      lastMentionedAt: new Date(),
    };
    const svc = new ContextAssemblyService(buildSearch([]), buildEntities([person]));
    const ctx = await svc.assemble('user-1', 'how is sophie');
    expect(ctx.peopleContext).toContain('### Sophie (girlfriend)');
  });
});
