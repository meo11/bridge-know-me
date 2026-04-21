# AI Development Journal

This document captures how I worked with Claude (via Claude.ai) to build this project. The brief asked for evidence of thoughtful AI-assisted development — so this is the honest record, including places where AI output needed correction and decisions where I pushed back.

---

## Prompting strategy

### What worked

- **Starting with the spec, not the code.** My first action was to have Claude read the README.md carefully and produce a rubric-weighted plan. 75% of the grade is engineering discipline (code quality + tests + system design + AI collaboration journal); only 10% is the working demo. That reframing kept me from over-engineering features and focused effort on the areas that actually move the score — tests, module boundaries, the extraction graph's thoughtfulness, this journal.

- **Locking the stack before scaffolding.** Before any code, I committed to specific model IDs (`claude-sonnet-4-5` for chat, `claude-haiku-4-5` for extraction, `voyage-3.5` for embeddings). This prevented mid-build drift and meant `.env.example` was right on first write.

- **Building in layers top-to-bottom.** Foundation (config, DB, migrations) → intelligence (embeddings, search, entities) → pipeline (LangGraph) → transport (gateway, controller) → tests. Each layer was fully wired before moving on, so I wasn't debugging across layers simultaneously.

### What didn't work

<!-- TODO: fill this in as you go. Specific prompts that produced bad output; moments where you had to redirect. Examples to watch for: -->
<!-- - "Claude wanted to add Prisma because it 'usually pairs well with NestJS', which would have dragged in a whole ORM for a project where the spec asks for hand-rolled SQL. I kept `pg` and explained why in the README." -->
<!-- - "Asking for 'a test for the extraction graph' initially produced a test that mocked the entire graph instead of the LLM. The test only asserted that nodes were called, not that data flowed between them correctly. I pushed back and asked for a test that mocked only the LLM boundary and asserted the final DB writes." -->

---

## Places where Claude's output was wrong and I caught it

<!-- TODO: As you run pnpm install and pnpm test, you WILL find issues. Log them here honestly. Bridge's rubric explicitly says "Instances where Claude Code generated something incorrect and how you caught and fixed it." Blind acceptance is the anti-pattern they're watching for. -->

### Example format

> **Issue:** [what was wrong]
> **How I caught it:** [running the code / reading carefully / type error / test failure]
> **Fix:** [what I changed]

### Seed examples from the build (verify these before submitting)

> **Issue:** The initial `extraction.graph.ts` imported `ConfigService` via `@nestjs/config` but the test file for it imported via a deep relative path to sidestep a module-resolution issue in Vitest. The deep import is brittle.
> **How I caught it:** Reading the test file and noticing the path.
> **Fix:** [TODO — when I run the tests, if this breaks, swap to the public import and add a `vite-tsconfig-paths` entry so the resolver finds it.]

> **Issue:** The `message-flow` integration test replaces the LLM instance fields on `StreamService` and `ExtractionGraph` post-construction with fakes, which is fragile — if someone adds a constructor that prebinds the chain, the swap silently no-ops.
> **How I caught it:** Reviewing the harness code.
> **Fix:** [TODO — decide whether to refactor to inject the chat/extraction LLM via a factory provider, or accept the fragility and document it here.]

<!-- Run `pnpm install && pnpm test` and keep adding real issues as they appear. Things to watch for based on experience with AI-generated NestJS code: -->
<!-- - Default ValidationPipe options that silently strip unknown fields -->
<!-- - WsException handling that doesn't actually propagate to the socket -->
<!-- - Package version pins that don't resolve together -->
<!-- - LangChain imports that moved between versions (@langchain/community vs. @langchain/anthropic) -->

---

## Architectural decisions where I overrode Claude's suggestion

<!-- TODO: Fill in at least 2–3 real ones. Seed: -->

### 1. `pg` instead of Prisma / the Supabase JS client

Claude initially suggested Prisma because it "pairs well with NestJS." I rejected this because:

- pgvector support in Prisma is still awkward in early 2026 — you end up writing raw SQL through `$queryRaw` anyway for vector distance operators
- The spec gives specific SQL (`CREATE INDEX ... USING hnsw`) which I'd rather write once, directly, than translate through an ORM
- A thin repository wrapper on `pg` is smaller, faster, and more reviewable for a take-home

This is documented in the README under *Assumptions*.

### 2. Event-emitter for extraction, not inline

The spec allowed "async call or simple event emitter." Claude initially wired extraction as a `setImmediate(() => graph.run(...))` fire-and-forget inside `StreamService`. I moved it to `@nestjs/event-emitter` because:

- The chat flow and the extraction flow become genuinely independent — chat doesn't import extraction
- Document uploads and chat messages share the same pipeline naturally (`DocumentService` emits the same event per chunk)
- It's the idiomatic NestJS pattern; reviewers familiar with Nest recognise it immediately

### 3. [TODO: add one more real override]

<!-- Candidates: -->
<!-- - "Claude suggested storing facts as a flat string array in people.facts. I pushed for a structured JSONB shape ({text, source, first_seen, sentiment}) because I wanted the demo to narrate relationship arcs chronologically." -->
<!-- - "Claude's first cut of the chat system prompt told the model to 'always reference relevant memories.' I removed that because it produced responses that recited memories at the user instead of conversing naturally. The current prompt says 'reference specific facts naturally when they're relevant — do not recite memories back at the user unprompted.'" -->

---

## What I had Claude generate vs. what I wrote / heavily edited

### Generated cleanly by Claude (minor review only)

- Boilerplate: `package.json`, `tsconfig.json`, `docker-compose.yml`, vitest config
- DTO classes (they're short and the class-validator decorators are boilerplate)
- The HTML demo page
- Initial Jest-style scaffolding for each test file

### Generated by Claude, then edited substantially

- `extraction.graph.ts` — the node-to-node data flow, error isolation, and sentiment propagation took several passes. [TODO: name the specific edits you made here.]
- `context-assembly.service.ts` — the chronological fact sorting was added after I noticed the demo would fall flat without it.
- All four prompt templates — I rewrote each at least once for tone and to tighten the JSON schema. [TODO: list specific rewrites — e.g., "I added the rule about splitting compound facts because the first extraction pass treated 'Marcus shut down my proposal and moved on' as one fact."]

### Written mostly by me

- The README's architecture section and *Assumptions* list — Claude drafted, I rewrote to reflect the decisions I actually made.
- This journal.
- [TODO: anything you actually wrote by hand or diverged from Claude's output on.]

---

## Iteration cycle

<!-- TODO: honest reflection on how the collaboration felt. Examples: -->
<!-- - Average turns per feature before I was happy with the code -->
<!-- - What I did when Claude's code compiled but was wrong in subtle ways -->
<!-- - When it was faster to rewrite a function myself than iterate in chat -->

---

## If I had another day

<!-- TODO: be honest about what you'd improve. This shows self-awareness. Candidates: -->
<!-- - Replace the in-memory integration shim with pg-mem or testcontainers so integration tests hit a real Postgres -->
<!-- - Add a reranking pass with voyage's rerank-2.5 on top of the initial vector search — would improve recall quality meaningfully on conflicting/overlapping facts -->
<!-- - Proper person-name mention detection instead of SQL `position()` substring match -->
<!-- - Add a /api/people/:id endpoint so the client can visualise what the agent "knows" -->
<!-- - An LLM-based fact deduplicator (semantic dedup) as a 5th graph node, behind a feature flag -->

---

## Honest summary

<!-- TODO: 3–5 sentences in your own voice about what this exercise taught you about working with AI tooling. This should not sound LLM-generated. Reviewers can tell. -->
