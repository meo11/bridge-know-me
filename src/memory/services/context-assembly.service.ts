import { Injectable } from '@nestjs/common';
import { EntityService, Person, PersonFact } from '../../entities/services/entity.service';
import {
  SemanticSearchService,
  SemanticSearchResult,
} from './semantic-search.service';

export interface AssembledContext {
  memoryContext: string;
  peopleContext: string;
  rawMemories: SemanticSearchResult[];
  rawPeople: Person[];
}

/**
 * Pulls the two flavours of context the chat prompt needs:
 *   - top-k semantic search results (messages + documents)
 *   - facts about any people mentioned by name in the current turn
 *
 * Both are formatted as plain text ready to drop into the prompt
 * template, with stable formatting so tests can assert against it.
 */
@Injectable()
export class ContextAssemblyService {
  constructor(
    private readonly search: SemanticSearchService,
    private readonly entities: EntityService,
  ) {}

  async assemble(userId: string, userMessage: string): Promise<AssembledContext> {
    const [memories, people] = await Promise.all([
      this.search.search(userId, userMessage),
      this.entities.findMentioned(userId, userMessage),
    ]);

    return {
      memoryContext: this.formatMemories(memories),
      peopleContext: this.formatPeople(people),
      rawMemories: memories,
      rawPeople: people,
    };
  }

  private formatMemories(memories: SemanticSearchResult[]): string {
    if (memories.length === 0) {
      return '(no relevant memories retrieved for this turn)';
    }
    return memories
      .map((m, i) => {
        const kind =
          m.source === 'document'
            ? 'from a document you uploaded'
            : m.source === 'memory'
              ? 'a fact I previously extracted'
              : 'from our past conversation';
        return `[${i + 1}] (${kind}) ${m.content.trim()}`;
      })
      .join('\n');
  }

  private formatPeople(people: Person[]): string {
    if (people.length === 0) {
      return '(no known people mentioned in this turn)';
    }
    return people
      .map((p) => {
        const header = p.relationship
          ? `### ${p.name} (${p.relationship})`
          : `### ${p.name}`;
        const facts = p.facts.length > 0 ? this.formatFacts(p.facts) : '(no facts yet)';
        return `${header}\n${facts}`;
      })
      .join('\n\n');
  }

  private formatFacts(facts: PersonFact[]): string {
    // Order by first_seen so relationship arcs read chronologically.
    const sorted = [...facts].sort((a, b) => a.first_seen.localeCompare(b.first_seen));
    return sorted
      .map((f) => {
        const tone = f.sentiment ? ` [${f.sentiment}]` : '';
        return `- ${f.text}${tone}`;
      })
      .join('\n');
  }
}
