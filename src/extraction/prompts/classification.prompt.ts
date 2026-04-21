import { ChatPromptTemplate } from '@langchain/core/prompts';

/**
 * Stage 2 of the extraction graph. Takes the raw extraction and
 * refines each memory's category + attaches sentiment. This is
 * what lets the demo answer "how did your relationship with
 * Marcus evolve?" — sentiment-tagged facts make the arc legible.
 */
export const classificationPrompt = ChatPromptTemplate.fromMessages([
  [
    'system',
    `You refine pre-extracted memory entries.

For each memory you are given, return a JSON array of the same length where each element has this shape — no prose, no markdown fences:

[
  {{
    "content": "string — unchanged from input",
    "category": "fact | preference | relationship | emotion",
    "sentiment": "positive | negative | neutral",
    "importance": "low | medium | high",
    "person_name": "string | null — unchanged from input"
  }}
]

## Rules

- You may CHANGE the category if the input miscategorised it. Emotional statements go under "emotion"; stated preferences go under "preference"; interpersonal dynamics go under "relationship"; everything else is "fact".
- Sentiment is from the user's perspective in the text.
- Importance: "high" for life events, health, major relationship changes, career moves; "medium" for recurring themes or notable interactions; "low" for passing mentions.
- Preserve array order exactly. The output length must equal the input length.`,
  ],
  [
    'user',
    `Classify these memory entries:

{memories_json}`,
  ],
]);
