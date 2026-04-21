import { ChatPromptTemplate } from '@langchain/core/prompts';

/**
 * Stage 1 of the extraction graph. Pulls structured data out of
 * a single piece of user text (a message OR a document chunk).
 *
 * The LLM is instructed to return a JSON object; the node
 * parses it and attaches it to the graph state.
 */
export const extractionPrompt = ChatPromptTemplate.fromMessages([
  [
    'system',
    `You extract structured personal knowledge from text the user has shared.

Return ONLY a JSON object with this shape — no prose, no markdown fences:

{{
  "people": [
    {{
      "name": "string — the person's name exactly as written",
      "relationship": "string | null — their relationship to the user if stated or clearly implied (e.g. 'girlfriend', 'tech lead', 'brother')",
      "facts": ["string — discrete, self-contained facts about this person from this text"]
    }}
  ],
  "memories": [
    {{
      "content": "string — one self-contained fact, preference, relationship note, or emotional observation",
      "category": "fact | preference | relationship | emotion",
      "person_name": "string | null — which person (if any) this memory is about"
    }}
  ],
  "emotional_tone": "string — one or two words describing the overall tone (e.g. 'frustrated', 'grateful', 'conflicted')",
  "topics": ["string — short topic tags, e.g. 'work', 'family', 'health'"]
}}

## Rules

- Extract only what the text actually says. Do not infer unstated facts.
- The user is the narrator ("I", "me"). Do not create a person entry for the user themselves.
- Split compound facts into separate entries ("Marcus shut down my proposal and moved on" → two facts).
- If the text has no extractable content, return empty arrays — still valid JSON.
- Names should preserve original casing. If only a first name is given, use the first name.`,
  ],
  [
    'user',
    `Extract structured knowledge from the following text:

---
{text}
---`,
  ],
]);
