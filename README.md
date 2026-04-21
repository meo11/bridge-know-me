# Bridge — "Know Me" Conversational Memory Agent

A NestJS backend that engages users in conversation, progressively learns about the people and events in their life, accepts document uploads (journals, notes) that get chunked + embedded, and uses semantic memory retrieval to reference past conversations and documents naturally.

Submitted by **Mayowa Oladipo** for the Bridge take-home.

---

## Quick start

```bash
# 1. Start Postgres + pgvector (migrations run automatically on first boot)
docker-compose up -d

# 2. Install deps
pnpm install

# 3. Copy .env.example → .env and fill in your API keys
cp .env.example .env
$EDITOR .env   # set ANTHROPIC_API_KEY and VOYAGE_API_KEY

# 4. Run the dev server
pnpm start:dev

# 5. Open the demo client
open public/demo.html
```

Default ports: backend on `3000`, Postgres on `5432`.

---

## Tech stack

| Layer          | Choice                                                              |
| -------------- | ------------------------------------------------------------------- |
| Runtime        | Node.js 22, TypeScript 5.7 (strict, no `any`)                       |
| Framework      | NestJS 11                                                           |
| DB             | Postgres 16 + pgvector (`pgvector/pgvector:pg16` via docker-compose) |
| DB client      | `pg` (node-postgres) — see *Assumptions* below                      |
| Chat LLM       | `claude-sonnet-4-5` via `@langchain/anthropic` (streaming)          |
| Extraction LLM | `claude-haiku-4-5` via `@langchain/anthropic` (JSON output)         |
| Embeddings     | `voyage-3.5` (1024-dim) via `@langchain/community`                  |
| Orchestration  | `@langchain/langgraph` (4-node graph)                               |
| Real-time      | `@nestjs/websockets` + `socket.io`                                  |
| Validation     | `class-validator` + `class-transformer`                             |
| Events         | `@nestjs/event-emitter`                                             |
| Tests          | Vitest                                                              |
| Package mgr    | pnpm                                                                |

All model IDs are configurable via environment variables.

---

## Architecture

```
                           ┌────────────────────┐
 client  ──ws:chat:send──▶ │   ChatGateway      │ ──▶ StreamService
                           │   (Socket.io)      │          │
                           └────────────────────┘          │ persist user msg
                                                           │ emit message.persisted
                                                           ▼
                                               ┌────────────────────┐
                                               │ ContextAssembly    │
                                               │  ← SemanticSearch  │ ◀── pgvector
                                               │  ← EntityService   │      HNSW
                                               └────────────────────┘
                                                           │
                                                           ▼
                                               ChatAnthropic (stream)
                                                           │
                                            chunks ◀──────┤
                                                           ▼
                                                  persist assistant msg
                                                  emit chat:complete

                    ┌──────────────────── message.persisted event ───────────────┐
                    ▼                                                             │
           ┌────────────────────┐                                                 │
           │ ExtractionListener │ ─▶ embed + store in message_embeddings          │
           └────────────────────┘ ─▶ run LangGraph: extract → classify →          │
                                               dedupe → store                     │
                                                                                  │
 REST POST /api/conversations/:id/upload ─▶ DocumentService ─ per-chunk ──────────┘
                                             (chunk + emit)
```

### Module layout

```
src/
├── chat/               # WebSocket gateway, stream service, conversations
├── common/             # DatabaseService with RLS-scoped transactions
├── config/             # Env validation
├── documents/          # Upload REST endpoint + chunking
├── embeddings/         # Voyage wrapper with graceful degradation
├── entities/           # people table + dedup/merge
├── extraction/
│   ├── graph/          # 4-node LangGraph + event listener
│   └── prompts/        # ChatPromptTemplate files (3)
└── memory/             # Semantic search + context assembly
```

### The 4-node extraction graph

`extract → classify → dedupe → store`

1. **extract** — LLM returns JSON: people, memories, tone, topics.
2. **classify** — LLM refines each memory with category, sentiment, importance. This is what lets the agent narrate *arcs* (Marcus went from antagonist to mentor) instead of flat fact lists.
3. **dedupe** — Looks up each person; drops facts whose text already exists (case/whitespace-insensitive); attaches sentiment tags.
4. **store** — Upserts people (`INSERT ... ON CONFLICT` via the unique `(user_id, LOWER(name))` key), batch-embeds memories, writes `memory_entries` rows linked to people and embeddings.

The graph is wrapped in a top-level `try/catch` in `ExtractionGraph.run()` so a parser error or LLM failure never breaks the chat flow.

### How people-fact timelines work (the Marcus demo)

`people.facts` is a JSONB array of `{ text, source, first_seen, sentiment? }` objects. `ContextAssemblyService` sorts by `first_seen` before formatting for the prompt, so when the user asks "tell me about Marcus," the agent sees:

```
### Marcus (tech lead)
- Shut down my event-driven architecture proposal in a team meeting [negative]
- Said we would revisit the proposal in January [positive]
- Approved the Q1 architecture roadmap [positive]
```

Sonnet trivially narrates this as an arc.

---

## Non-functional requirements

| NFR                              | Where                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------- |
| **NFR1** Vector search < 200ms   | HNSW index (`m=16, ef_construction=64`); search timeout enforced in `EmbeddingService` |
| **NFR2** Token-by-token streaming | `StreamService` pipes LangChain's `.stream()` into `chat:chunk` events                |
| **NFR3** Graceful degradation    | `SemanticSearchService.recencyFallback()` used when embedding returns `degraded: true`; unit-tested |
| **NFR4** No `console.log`        | `eslint` rule enforces it; every service uses `Logger`                                |
| **NFR5** No `any`                | `tsconfig` `strict: true` + `noImplicitAny`; `unknown` with narrowing used throughout |
| **NFR6** Config via env          | `.env.example` ships; `AppConfig` class-validated at boot                             |

---

## Testing

```bash
pnpm test            # unit + integration
pnpm test:cov        # with coverage report
```

### Unit tests (6, targeting the services named in the spec)

- `embedding.service.spec.ts` — mocked provider; verifies dimension check, timeout degradation, batch handling
- `semantic-search.service.spec.ts` — mocked DB + embedder; verifies top-k SQL, source filter param, recency fallback path
- `entity.service.spec.ts` — case-insensitive name dedup, fact-text dedup, merge-vs-insert paths
- `context-assembly.service.spec.ts` — chronological fact ordering, source labelling, placeholder when empty
- `extraction.graph.spec.ts` — all 4 nodes run; classify→dedupe→sentiment wiring; bad JSON handled; document-vs-message source tagging; error isolation
- `stream.service.spec.ts` — chunk emission order, message persistence, RLS scoping on every write, event emission

### Integration tests (2)

- `message-flow.integration.spec.ts` — chat → persist → embed → extract → follow-up → context recalls the entity
- `document-flow.integration.spec.ts` — upload → chunk → embed each → extract → semantic search retrieves chunk

The integration tests run against an in-memory store (`test/integration/in-memory-store.ts`) that implements just the SQL patterns this app emits. See *Assumptions* for why.

---

## Assumptions

Per the spec: *"document your assumption and keep moving."* Here they are.

1. **`pg` instead of an ORM or the Supabase JS client.** The spec allows either. Raw `pg` + a thin repository pattern is faster to write, easier to review, and gives direct control over pgvector SQL. TypeORM/Prisma both have awkward pgvector ergonomics in early 2026.

2. **RLS via session variable, not a JWT or Supabase Auth.** `DatabaseService.withUser()` wraps every query in a transaction and sets `app.current_user_id` via `SET LOCAL`. The RLS policies in `migrations/001_initial_schema.sql` read this value. This matches how Supabase itself scopes RLS when you're not using their auth service and satisfies the spec's "RLS policies scoped to user_id" requirement.

3. **Extraction is decoupled via `@nestjs/event-emitter`.** The spec allows "a simple event emitter — no Inngest required." After persisting a message or document chunk, `StreamService` / `DocumentService` emit `message.persisted`, and `ExtractionListener` handles embedding + running the LangGraph pipeline. This overlaps extraction with chat generation and keeps the user-facing latency clean.

4. **Assistant messages are not fed to the extraction pipeline.** The pipeline extracts *what the user knows*; assistant turns describe the user, not the user's own knowledge. Assistant turns are still persisted to `conversation_messages` for history, but don't get embedded or extracted.

5. **Integration tests use an in-memory SQL shim.** Full pg-mem or testcontainers would be more faithful; I traded that for test suite speed and document the trade-off openly. The shim implements exactly the query patterns the app issues and throws loudly on any new shape. True DB-level behaviour (real RLS, real HNSW ranking) is verified via the Loom demo and can be exercised with `docker-compose up` locally.

6. **Person-name mention detection uses SQL `position()`, not regex/NLP.** Substrings can cause false positives (e.g., "Mark" inside "marketing"). For the journal test data and the demo this is sufficient. A production iteration would use a proper entity linker or an extraction-time mention pass.

7. **Document chunking is paragraph-first with a sentence-split fallback for oversized paragraphs.** 500-char default chunk size, 50-char overlap. Configurable via env vars.

8. **Sentiment and importance flow from classify → dedupe → fact records.** The classification node's sentiment gets attached to each new fact on its associated person, which is what makes the relationship-arc demo work.

---

## What's not included (and why)

- **No Supabase Auth / JWT** — spec says "simple auth only, userId in query params".
- **No frontend framework** — `public/demo.html` is a single static file; the spec says this isn't evaluated. It exists to make the Loom smoother.
- **No production-grade observability** — Nest's `Logger` is sufficient for this scope.
- **No rate limiting / request deduplication** — out of scope for a take-home.

---

## Scripts

| Script              | What it does                    |
| ------------------- | ------------------------------- |
| `pnpm start:dev`    | Dev server with hot reload      |
| `pnpm build`        | Compile to `dist/`              |
| `pnpm test`         | Run all tests                   |
| `pnpm test:cov`     | Tests + coverage report         |
| `pnpm typecheck`    | `tsc --noEmit`                  |
| `pnpm lint`         | ESLint                          |

---

## Files to read first (reviewer tour)

1. [`migrations/001_initial_schema.sql`](./migrations/001_initial_schema.sql) — the data model, RLS policies, HNSW index.
2. [`src/extraction/graph/extraction.graph.ts`](./src/extraction/graph/extraction.graph.ts) — the 4-node pipeline, state shape, error isolation.
3. [`src/entities/services/entity.service.ts`](./src/entities/services/entity.service.ts) — dedup + merge logic that powers the arc demo.
4. [`src/memory/services/context-assembly.service.ts`](./src/memory/services/context-assembly.service.ts) — what the chat prompt actually sees each turn.
5. [`AI_DEV_JOURNAL.md`](./AI_DEV_JOURNAL.md) — how this was built with AI tooling.
