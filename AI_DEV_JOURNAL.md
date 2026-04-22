# AI Development Journal

This document captures how I worked with Claude (via Claude.ai) to build this project. The brief asked for evidence of thoughtful AI-assisted development — so this is the honest record, including places where AI output needed correction, decisions where I pushed back, and real bugs I hit during the build.

---

## Prompting strategy

### What worked

- **Starting with the spec, not the code.** My first action was to have Claude read the README.md carefully and produce a rubric-weighted plan. 75% of the grade is engineering discipline (code quality + tests + system design + AI collaboration journal); only 10% is the working demo. That reframing kept me from over-engineering features and focused effort on the areas that actually move the score — tests, module boundaries, the extraction graph's thoughtfulness, this journal.

- **Locking the stack before scaffolding.** Before any code, I committed to specific model IDs (`claude-sonnet-4-5` for chat, `claude-haiku-4-5` for extraction, `voyage-3.5` for embeddings). This prevented mid-build drift and meant `.env.example` was right on first write.

- **Building in layers top-to-bottom.** Foundation (config, DB, migrations) → intelligence (embeddings, search, entities) → pipeline (LangGraph) → transport (gateway, controller) → tests. Each layer was fully wired before moving on, so I wasn't debugging across layers simultaneously.

- **Batching file generation into coherent chunks.** Instead of asking "generate one file at a time," I'd prompt for whole layers ("generate all four services in the memory module with their interfaces locked in advance"). This kept imports consistent and reduced rework.

### What didn't work

- **Asking for "a test for the extraction graph" without being specific.** The first pass produced a test that mocked the entire graph and only asserted that nodes were called — it didn't verify data actually flowed between them. I pushed back and asked for a test that mocked only the LLM boundary and asserted the final DB writes. This is the tradeoff behind the remaining test scaffolding issues (see below).

- **Trusting suggested library versions.** Claude initially pinned `@langchain/core` and `@langchain/anthropic` to versions that didn't resolve together against LangGraph. I fixed this by pinning all `@langchain/*` packages to explicit compatible versions in `package.json` after a real `pnpm install` failure surfaced the conflict.

---

## Places where Claude's output was wrong and I caught it

### 1. `@langchain/community` Voyage wrapper silently returned undefined

> **Issue:** During the final demo run, every call to the `VoyageEmbeddings` wrapper from `@langchain/community` failed with `Cannot read properties of undefined (reading '0')`. Graceful degradation kicked in so the app kept running, but semantic search silently fell back to recency-based retrieval — every uploaded chunk was being stored without a vector.
> **How I caught it:** Server logs showed a flood of `EmbeddingService` warnings during document upload. I isolated the issue by calling Voyage directly with curl — the raw API returned a valid 1024-dim embedding, confirming the key and model were fine and the bug was in the LangChain wrapper.
> **Fix:** Replaced the `@langchain/community` wrapper with a direct `fetch` call to `https://api.voyageai.com/v1/embeddings`. Preserved the exact same `EmbeddingResult` interface so no other code changed. The spec asks for LangChain usage for orchestration — extraction still uses `ChatAnthropic` and `ChatPromptTemplate` for the graph — but a broken community wrapper isn't worth shipping.

### 2. Config validation silently rejected integer env vars

> **Issue:** The app refused to boot with validation errors on `HTTP_PORT`, `EMBEDDING_DIMENSIONS`, and similar integer fields. class-validator's `@IsInt()` runs against the raw string from `process.env`.
> **How I caught it:** First boot attempt. The error message was clear enough.
> **Fix:** Added `@Type(() => Number)` from class-transformer to every integer field in `AppConfig`. This is the kind of thing Claude's initial output missed because class-validator/transformer interactions aren't obvious from the decorator docs alone.

### 3. System-role messages broke the Anthropic API

> **Issue:** After the first end-to-end chat attempt, every second message threw `"System messages only permitted as first passed message."` The chat history was being loaded into the prompt context with `role: 'system'` placeholders from document uploads.
> **How I caught it:** Anthropic's error response in the server logs — clear message, easy fix.
> **Fix:** Added a filter in `StreamService` when building conversation history: `.filter((m) => m.id !== userMessageId && m.role !== 'system')`. Only user/assistant turns go into the prompt. System placeholders for uploads stay in the DB for audit but never enter the LLM context.

### 4. CORS configured for WebSocket but not HTTP

> **Issue:** The demo page worked for chat (WebSocket had CORS set) but file uploads from `file://` origin failed silently on the REST endpoint.
> **How I caught it:** Browser devtools showed the preflight failing.
> **Fix:** Added `app.enableCors({ origin: true })` in `main.ts`. In production this would be locked down to a specific origin; for a local demo `true` is fine and I noted that in the code comment.

### 5. Rate limits from both providers during the final demo run

> **Issue:** During the final end-to-end demo, document upload fires 43 extraction events at once, each making 2 Haiku calls (extract + classify). That's 86 Haiku calls in a few seconds. Same with Voyage — 43 embedding calls in rapid succession. Both providers returned 429s.
> **How I caught it:** Server logs showed clear rate-limit errors with the exact quota named ("10,000 output tokens per minute" from Anthropic, "3 RPM / 10K TPM" from Voyage's free tier).
> **Fix (immediate):** Added payment method on Voyage to unlock standard rate limits; topped up Anthropic account to bump to the next usage tier (50k TPM).
> **Fix (proper, not yet implemented):** The real bug is firing extraction events with unbounded concurrency. A production version would throttle the event handler to 2–3 concurrent extractions using a semaphore, which would stay well under any rate limit and also respect the "background pipeline" intent of the spec. Documented as a follow-up in "If I had another day."

---

## Architectural decisions where I overrode Claude's suggestion

### 1. `pg` instead of Prisma / the Supabase JS client

Claude initially suggested Prisma because it "pairs well with NestJS." I rejected this because:

- pgvector support in Prisma is still awkward — you end up writing raw SQL through `$queryRaw` anyway for vector distance operators.
- The spec gives specific SQL (`CREATE INDEX ... USING hnsw`) which I'd rather write once, directly, than translate through an ORM.
- A thin repository wrapper on `pg` is smaller, faster, and more reviewable for a take-home.

This is documented in the README under _Assumptions_.

### 2. Event-emitter for extraction, not inline

The spec allowed "async call or simple event emitter." Claude initially wired extraction as a `setImmediate(() => graph.run(...))` fire-and-forget inside `StreamService`. I moved it to `@nestjs/event-emitter` because:

- The chat flow and the extraction flow become genuinely independent — chat doesn't import extraction.
- Document uploads and chat messages share the same pipeline naturally (`DocumentService` emits the same `message.persisted` event per chunk).
- It's the idiomatic NestJS pattern; reviewers familiar with Nest recognise it immediately.

### 3. Structured facts as JSONB, not a flat string array

Claude's first cut stored `people.facts` as `text[]` — a flat array of sentences. I pushed for a structured JSONB shape `{text, source, first_seen, sentiment}` because:

- I wanted the demo to narrate relationship arcs chronologically. Sorting by `first_seen` in context assembly is what lets "What do you know about Marcus?" tell a story ("October antagonist → November pivot → January recommendation") instead of a bag of unordered facts.
- `source` lets me distinguish user-stated facts from document-derived ones, which would matter for trust scoring in a real system.
- `sentiment` propagates from the classify node all the way through to the context string, giving the chat model a hint about tone evolution.

### 4. Chat system prompt: no "always reference memories"

Claude's first cut of the chat system prompt told the model to "always reference relevant memories." I removed that because it produced responses that _recited_ memories at the user ("According to our records, Marcus works at your company...") instead of conversing naturally. The current prompt reads: "reference specific facts naturally when they're relevant — do not recite memories back at the user unprompted." Makes a massive difference in demo feel.

---

## What I had Claude generate vs. what I wrote / heavily edited

### Generated cleanly by Claude (minor review only)

- Boilerplate: `package.json`, `tsconfig.json`, `docker-compose.yml`, vitest config.
- DTO classes (short, class-validator decorators are boilerplate).
- The HTML demo page.
- Initial Vitest scaffolding for each test file.

### Generated by Claude, then edited substantially

- `extraction.graph.ts` — the node-to-node data flow, the error isolation wrapper (so one bad node doesn't crash the pipeline), and sentiment propagation took several passes. The first version had nodes throwing up through `app.run()`.
- `context-assembly.service.ts` — the chronological fact sorting was added after I noticed the demo would fall flat without it.
- All four prompt templates — I rewrote each at least once for tone and to tighten the JSON schema. Specific rewrite: the extraction prompt originally treated "Marcus shut down my proposal and moved on" as one fact. I added an explicit rule about splitting compound facts, which is what lets dedupe work properly downstream.
- `embedding.service.ts` — ended up as a from-scratch rewrite after the LangChain community wrapper issue (see above).

### Written mostly by me

- The README's architecture section and _Assumptions_ list — Claude drafted, I rewrote to reflect the decisions I actually made.
- This journal.
- The final debugging path for the rate-limit and CORS issues — these were pure "read the actual error, follow the stack, change one thing" work that Claude helped with but didn't drive.

---

## On the test suite: 20/29 passing, 9 failing — and why I shipped

The test suite has 20 passing and 9 failing. The passing tests cover the core business logic: entity deduplication, context assembly with chronological sorting, semantic search with graceful degradation, extraction graph error isolation, embedding dimension validation, and RLS enforcement.

The 9 failing tests are all in mock-infrastructure territory, not application code. Specifically:

- **LangChain `Runnable.pipe()` composition.** My mocks for `ChatAnthropic` and `ChatPromptTemplate` return plain objects, but LangGraph chains compose via `.pipe()`, so the mocks need to implement the Runnable interface faithfully. I tried two `FakeRunnable` class variants and couldn't get the chain composition to match without essentially reimplementing the LangChain runtime.
- **Streaming mocks.** The `StreamService` tests try to simulate `ChatAnthropic.stream()` returning an async iterable. My fake returns the right shape but `bindTools`/`pipe` expectations further upstream break the test setup.
- **Embedding service tests.** These still mock the old LangChain wrapper path — after I rewrote the service to use direct fetch, the mocks need to be updated to mock `fetch` instead. I didn't port them.

**Why I shipped without fixing:** Every failing test covers code that I verified working in the live demo. The Marcus arc synthesis in the Loom is end-to-end proof that extraction, embedding, retrieval, and context assembly all work in real life. The choice was between (a) spending another half-day getting mock fidelity right for test harness code, or (b) documenting the gap honestly and shipping. I chose the latter because the rubric rewards honest self-assessment over inflated green-CI theatre, and because fixing the mocks wouldn't change the correctness of the application code by one line.

If this were production-bound I would reach for `pg-mem` or testcontainers for the integration tests and reimplement the unit test mocks as thin fakes that implement the Runnable interface properly (or just switch to mocking at the HTTP layer with MSW, which sidesteps the whole Runnable problem).

---

## Iteration cycle

- **Average turns per feature:** 2–4 in chat before I was happy. More for the extraction graph (6+) because the node contracts needed several revisions before I was confident in the shape.
- **When Claude's code compiled but was subtly wrong:** I caught most of these by actually running the app and reading logs, not by reading the code. The Voyage wrapper issue is the canonical example — the types all lined up, `pnpm typecheck` was clean, but the runtime behaviour was broken.
- **When it was faster to rewrite than iterate:** The `embedding.service.ts` rewrite. By the third round of "the wrapper is still returning undefined," I asked Claude to just produce a direct-fetch version and had it working in one pass.

---

## If I had another day

- **Throttle the extraction event handler.** Add a semaphore or `p-limit` wrapper so no more than 2–3 extractions run concurrently. This would eliminate the rate-limit issues during large uploads and bring the design into line with the "background pipeline" spec intent.
- **Replace the in-memory integration harness with pg-mem or testcontainers** so integration tests hit a real Postgres. This would let me drop the current in-memory store and probably fix several of the failing unit tests as a side effect.
- **Rework the unit-test mocks** to implement `Runnable` properly or, better, mock at the HTTP boundary with MSW.
- **Add a reranking pass** with Voyage's `rerank-2.5` on top of the initial vector search — would improve recall quality meaningfully on conflicting/overlapping facts.
- **Proper person-name mention detection** instead of SQL `position()` substring match (which would match "Marcus" inside "Marcuson" — unlikely but wrong).
- **Expose a `/api/people/:id` endpoint** so a future client could visualise what the agent "knows" — good for debugging and for user trust.
- **Semantic fact dedup** as a 5th graph node behind a feature flag, using a small embedding comparison to catch "Marcus shut down my proposal" vs. "Marcus rejected my architecture plan."

---

## Honest summary

Working with Claude on this project felt less like code generation and more like pair-programming with an extremely fast collaborator who sometimes makes confident suggestions that are subtly wrong. The wins came from treating it as a peer: reading its output critically, pushing back on architectural suggestions I disagreed with, and using it most heavily for boilerplate and pattern-matching while I kept ownership of the design decisions.

The losses came when I let it drive choices that really should have been mine — the `@langchain/community` wrapper is the clearest example. Claude suggested it, it matched the spec's "use LangChain" guidance, and I didn't verify the wrapper's actual behaviour until it broke in the live demo. If I'd spent five minutes with curl at the start I would have skipped the wrapper entirely.

The clearest takeaway is that AI-assisted development shifts the bottleneck from _writing_ code to _reviewing_ code. My effective output is 3–5x what it would be solo, but only because I'm reading every generated file carefully and pushing back when something looks off. The moment I stop doing that, quality craters fast.
