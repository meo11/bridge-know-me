import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EntityService, PersonFact } from '../../src/entities/services/entity.service';
import { DatabaseService } from '../../src/common/database.service';

/**
 * These tests drive EntityService against a stubbed DatabaseService.
 * We intercept the two SQL queries it issues (SELECT existing, then
 * either UPDATE or INSERT) and return rows shaped like the real
 * Postgres response so the service's JSONB parsing runs end-to-end.
 */
describe('EntityService', () => {
  const mockQuery = vi.fn();
  const mockDb = {
    withUser: vi.fn((_uid: string, fn: (c: unknown) => Promise<unknown>) =>
      fn({ query: mockQuery }),
    ),
  } as unknown as DatabaseService;

  beforeEach(() => {
    mockQuery.mockReset();
    (mockDb.withUser as unknown as ReturnType<typeof vi.fn>).mockClear();
  });

  const sampleFact = (text: string, first_seen = '2026-01-01'): PersonFact => ({
    text,
    source: 'conversation',
    first_seen,
  });

  it('creates a new person when none exists with that name', async () => {
    // 1st query: SELECT existing → empty
    mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    // 2nd query: INSERT RETURNING
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'person-1',
          name: 'Marcus',
          relationship: 'tech lead',
          facts: [sampleFact('Shut down my proposal')],
          first_mentioned_at: new Date('2026-01-01'),
          last_mentioned_at: new Date('2026-01-01'),
        },
      ],
    });

    const svc = new EntityService(mockDb);
    const person = await svc.upsertPerson('user-1', {
      name: 'Marcus',
      relationship: 'tech lead',
      newFacts: [sampleFact('Shut down my proposal')],
    });

    expect(person.id).toBe('person-1');
    expect(person.facts).toHaveLength(1);
    // Should have issued SELECT then INSERT
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(mockQuery.mock.calls[1][0]).toContain('INSERT INTO people');
  });

  it('merges new facts into an existing person without duplicating', async () => {
    mockQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [
        {
          id: 'person-1',
          name: 'Marcus',
          relationship: 'tech lead',
          facts: [sampleFact('Shut down my proposal', '2025-10-03')],
          first_mentioned_at: new Date('2025-10-03'),
          last_mentioned_at: new Date('2025-10-03'),
        },
      ],
    });
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'person-1',
          name: 'Marcus',
          relationship: 'tech lead',
          facts: [
            sampleFact('Shut down my proposal', '2025-10-03'),
            sampleFact('Approved the revised proposal', '2025-12-09'),
          ],
          first_mentioned_at: new Date('2025-10-03'),
          last_mentioned_at: new Date('2025-12-09'),
        },
      ],
    });

    const svc = new EntityService(mockDb);
    const person = await svc.upsertPerson('user-1', {
      name: 'Marcus',
      newFacts: [
        sampleFact('Shut down my proposal', '2025-12-09'), // duplicate
        sampleFact('Approved the revised proposal', '2025-12-09'),
      ],
    });

    const updateSql = mockQuery.mock.calls[1][0] as string;
    const updateParams = mockQuery.mock.calls[1][1] as unknown[];
    expect(updateSql).toContain('UPDATE people');

    const mergedFacts = JSON.parse(updateParams[0] as string) as PersonFact[];
    expect(mergedFacts).toHaveLength(2);
    expect(mergedFacts.map((f) => f.text)).toEqual([
      'Shut down my proposal',
      'Approved the revised proposal',
    ]);
    expect(person.facts).toHaveLength(2);
  });

  it('is case-insensitive when deduplicating by name', async () => {
    mockQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [
        {
          id: 'person-1',
          name: 'Marcus',
          relationship: null,
          facts: [],
          first_mentioned_at: new Date(),
          last_mentioned_at: new Date(),
        },
      ],
    });
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'person-1',
          name: 'Marcus',
          relationship: null,
          facts: [sampleFact('new fact')],
          first_mentioned_at: new Date(),
          last_mentioned_at: new Date(),
        },
      ],
    });

    const svc = new EntityService(mockDb);
    await svc.upsertPerson('user-1', {
      name: 'marcus', // lowercase
      newFacts: [sampleFact('new fact')],
    });

    const selectSql = mockQuery.mock.calls[0][0] as string;
    expect(selectSql).toContain('LOWER(name) = LOWER($2)');
    // No INSERT happened — we found via LOWER match and did UPDATE
    expect(mockQuery.mock.calls[1][0]).toContain('UPDATE people');
  });

  it('treats fact text as equal case/whitespace-insensitively', async () => {
    mockQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [
        {
          id: 'p',
          name: 'Jake',
          relationship: null,
          facts: [sampleFact('Moves out in February')],
          first_mentioned_at: new Date(),
          last_mentioned_at: new Date(),
        },
      ],
    });
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'p',
          name: 'Jake',
          relationship: null,
          facts: [sampleFact('Moves out in February')],
          first_mentioned_at: new Date(),
          last_mentioned_at: new Date(),
        },
      ],
    });

    const svc = new EntityService(mockDb);
    await svc.upsertPerson('user-1', {
      name: 'Jake',
      newFacts: [sampleFact('  moves out in february  ')], // stylistically different
    });

    const mergedFacts = JSON.parse(
      (mockQuery.mock.calls[1][1] as unknown[])[0] as string,
    ) as PersonFact[];
    expect(mergedFacts).toHaveLength(1);
  });

  it('rejects empty names', async () => {
    const svc = new EntityService(mockDb);
    await expect(
      svc.upsertPerson('user-1', { name: '   ', newFacts: [] }),
    ).rejects.toThrow(/empty/);
  });

  it('findMentioned uses case-insensitive substring search', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'p-1',
          name: 'Sophie',
          relationship: 'girlfriend',
          facts: [],
          first_mentioned_at: new Date(),
          last_mentioned_at: new Date(),
        },
      ],
    });
    const svc = new EntityService(mockDb);
    const people = await svc.findMentioned('user-1', 'How is sophie doing?');
    expect(people).toHaveLength(1);
    expect(people[0].name).toBe('Sophie');
    const sql = mockQuery.mock.calls[0][0] as string;
    expect(sql).toContain('position(LOWER(name) IN LOWER($2))');
  });
});
