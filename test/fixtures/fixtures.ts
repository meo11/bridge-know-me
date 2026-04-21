/**
 * Test fixtures. Per the spec, unit tests MUST NEVER call real
 * embedding or LLM APIs. These helpers produce deterministic
 * data that exercises the code paths without network I/O.
 */

/** Deterministic 1024-dim unit vector keyed by a seed string. */
export function fixtureVector(seed: string, dim = 1024): number[] {
  const out = new Array<number>(dim);
  let state = 0;
  for (let i = 0; i < seed.length; i++) state = (state * 31 + seed.charCodeAt(i)) | 0;
  let sumSq = 0;
  for (let i = 0; i < dim; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    const v = (state / 0x7fffffff) * 2 - 1;
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  for (let i = 0; i < dim; i++) out[i] /= norm;
  return out;
}

export const MARCUS_EXTRACTION_RAW = {
  people: [
    {
      name: 'Marcus',
      relationship: 'tech lead',
      facts: [
        'Shut down my event-driven architecture proposal in a team meeting',
        'Did not let me finish presenting',
      ],
    },
  ],
  memories: [
    {
      content: 'Marcus shut down my architecture proposal in a team meeting',
      category: 'relationship',
      person_name: 'Marcus',
    },
  ],
  emotional_tone: 'frustrated',
  topics: ['work', 'management'],
};

export const MARCUS_CLASSIFIED = [
  {
    content: 'Marcus shut down my architecture proposal in a team meeting',
    category: 'relationship',
    sentiment: 'negative',
    importance: 'high',
    person_name: 'Marcus',
  },
];
