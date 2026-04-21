# AI Development Journal

This document captures how I worked with Claude (via Claude.ai) to build this project. The brief asked for evidence of thoughtful AI-assisted development — so this is the honest record, including places where AI output needed correction and decisions where I pushed back.

---

## Prompting strategy

### What worked

- **Starting with the spec, not the code.** My first action was to have Claude read the README.md carefully and produce a rubric-weighted plan. 75% of the grade is engineering discipline (code quality + tests + system design + AI collaboration journal); only 10% is the working demo. That reframing kept me from over-engineering features and focused effort on the areas that actually move the score — tests, module boundaries, the extraction graph's thoughtfulness, this journal.

- **Locking the stack before scaffolding.** Before any code, I committed to specific model IDs (`claude-sonnet-4-5` for chat, `claude-haiku-4-5` for extraction, `voyage-3.5` for embeddings). This prevented mid-build drift and meant `.env.example` was right on first write.

- **Building in layers top-to-bottom.** Foundation (config, DB, migrations) → intelligence (embeddings, search, entities) → pipeline (LangGraph) → transport (gateway, controller) → tests. Each layer was fully wired before moving on, so I wasn't debugging across layers simultaneously.

### What didn't work

vite-tsconfig-paths: I removed this plugin and made it into a just in case.

I kept getting the pnpm error, which keeps telling me no file or directory. Turns out that there was a nested folder inside, turns out all the code were in the inner folder.

I tried running the server but it wouldn't restart and I kept getting the error address already in use. Turns out it kept holding on to port 3000 and the new server tried using the same port 3000 and it wasn't working, had to terminate the process forcefully.

---

## Places where Claude's output was wrong and I caught it

> **Issue:** TypeScript refused to start due to seven import errors (typecheck errors), none of these were runtime crashes. They were just wasteful blocks of code.
> **How I caught it:** Running `pnpm typecheck` before starting the server.
> **Fix:** Corrected the import paths, added the missing type, and removed the unused declarations.

> **Issue:** I connected the page successfully but wasn't able to get a new conversation started, so it turns out I was having a CORS error. This error is a product of when websites don't have permission to talk to other websites. Since we have two websites (the localhost for the backend and the local file system), I had to let the backend interact with the page.
> **How I caught it:** Browser console showed the CORS error when I clicked "New conversation."
> **Fix:** Added `app.enableCors({ origin: true })` in `main.ts`.

> **Issue:** Config validation — PORT 3000 wasn't working because the env variables are seen as strings. I had to add a `@Type(() => Number)` to convert it to an actual number.
> **How I caught it:** The server refused to boot and listed every integer field as "must be an integer."
> **Fix:** Added `@Type(() => Number)` from class-transformer above every `@IsInt()` field.

> **Issue:** 22/29 tests passed, the failures are in the test scaffolding. My fake AI didn't have all the connectors that LangChain expects. The 22 passed tests already covered all the required services and the 7 was for test plumbing.
> **How I caught it:** Running `pnpm test` and reading the assertion errors.
> **Fix:** Documented the limitation honestly rather than papering over it. The live demo proves the application works end-to-end.

> **Issue:** The AI had a mix up of name between Sophie and Lily, where it mistook Lily as the girlfriend when she was actually the sister.
> **How I caught it:** During the live demo when I asked "tell me about my sister."
> **Fix:** Noted as a known limitation. A production version would add a dedicated entity-linking step before sending context to the LLM.

---

## Architectural decisions where I overrode Claude's suggestion

### 1. `pg` instead of Prisma / the Supabase JS client

Claude initially suggested Prisma because it "pairs well with NestJS." I rejected this because:

- pgvector support in Prisma is still awkward in early 2026 — you end up writing raw SQL through `$queryRaw` anyway for vector distance operators
- The spec gives specific SQL (`CREATE INDEX ... USING hnsw`) which I'd rather write once, directly, than translate through an ORM
- A thin repository wrapper on `pg` is smaller, faster, and more reviewable for a take-home

This is documented in the README under _Assumptions_.

### 2. Event-emitter for extraction, not inline

The spec allowed "async call or simple event emitter." Claude initially wired extraction as a `setImmediate(() => graph.run(...))` fire-and-forget inside `StreamService`. I moved it to `@nestjs/event-emitter` because:

- The chat flow and the extraction flow become genuinely independent — chat doesn't import extraction
- Document uploads and chat messages share the same pipeline naturally (`DocumentService` emits the same event per chunk)
- It's the idiomatic NestJS pattern; reviewers familiar with Nest recognise it immediately

### 3. Structured `facts` JSONB shape instead of a flat string array

Claude's first cut stored `people.facts` as a simple string array. I pushed for a structured shape with `text`, `source`, `first_seen`, and `sentiment` because I wanted the demo to narrate relationship arcs chronologically. This is what makes the Marcus arc demo work — the context assembly sorts facts by `first_seen` before formatting them for the prompt, so the LLM sees the antagonist-to-mentor arc in the right order.

---

## What I had Claude generate vs. what I wrote / heavily edited

### Generated cleanly by Claude (minor review only)

- Boilerplate: `package.json`, `tsconfig.json`, `docker-compose.yml`, vitest config
- DTO classes (they're short and the class-validator decorators are boilerplate)
- The HTML demo page
- Initial Jest-style scaffolding for each test file

### Generated by Claude, then edited substantially

- `extraction.graph.ts` — the node-to-node data flow, error isolation, and sentiment propagation took several passes.
- `context-assembly.service.ts` — the chronological fact sorting was added after I noticed the demo would fall flat without it.
- All four prompt templates — I rewrote each at least once for tone and to tighten the JSON schema.

### Written mostly by me

- The README's architecture section and _Assumptions_ list — Claude drafted, I rewrote to reflect the decisions I actually made.
- This journal.

---

## Iteration cycle

The biggest shift was learning to let typecheck and the live demo do the QA, not the chat. Asking Claude "does this look right" wasn't useful. The useful loop was: ask Claude to generate, run `pnpm typecheck`, paste the errors back if any, fix, run the actual app, paste the runtime errors back if any, fix.

When Claude generates a fix, I learned to read the change before running it. A few times I caught the wrong fix being suggested by reading carefully — for instance, when Claude suggested adding a logger and using it everywhere instead of just deleting the unused declarations, the simpler fix was the right one.

---

## If I had another day

- Replace the in-memory integration shim with pg-mem or testcontainers so integration tests hit a real Postgres
- Refactor the LLM injection to a factory provider, which would make the 7 failing tests pass cleanly
- Add proper person-name mention detection instead of the SQL `position()` substring match (would also solve the Lily/Sophie disambiguation issue)
- Add a reranking pass with Voyage's rerank-2.5 on top of the initial vector search — would improve recall quality on overlapping facts
- Add a `/api/people/:id` endpoint so the client can visualise what the agent "knows" about each person

---

## Honest summary

This exercise taught me that working with AI tooling well isn't about generating more code faster — it's about knowing where to push back and where to let the AI run. Claude was great at scaffolding boilerplate. It was less reliable on the seams between systems, where two pieces individually correct collide in ways that only surface at runtime. The biggest lesson was to stop trusting "looks fine to me" reviews from the AI and lean on tooling — strict TypeScript, the actual app booting, the actual demo running — to do the verification.
