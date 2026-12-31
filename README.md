# ResolveDesk

ResolveDesk is a multi-tenant support desk that retrieves help-center evidence, drafts a response, and leaves the final decision to a human agent. It combines lexical search and pgvector retrieval, checks generated claims against their cited evidence, and escalates questions it cannot support.

> **Project status:** Local development and evaluation project. Review the security and operations limitations below before any production use.

## What it does

- Accepts support requests through an organization-specific public portal or the staff inbox.
- Lets admins manage agents, support documents, retrieval settings, and evaluation experiments; agents review and action tickets.
- Indexes text and PDF documents as versioned chunks with full-text and vector indexes.
- Retrieves evidence with lexical, semantic, hybrid, or reranked strategies.
- Checks citations, quotes, numbers, negation, and conditions; abstains on weak, unsafe, conflicting, or unsupported evidence.
- Queues indexing, ticket-resolution, and evaluation jobs for a separate worker process.
- Records job attempts, retrieval stages, provider usage, latency, and configured cost estimates.

Approval is a human workflow: ResolveDesk does not send an answer to the customer by email.

## Architecture

```mermaid
flowchart LR
    Browser["Staff and public portal<br/>React + TypeScript + Vite"]
    API["FastAPI application<br/>auth, validation, tenant-scoped APIs"]
    DB[("PostgreSQL + pgvector<br/>documents, chunks, tickets, jobs, runs")]
    Queue["Durable job queue<br/>leases, retries, attempt history"]
    Worker["Background worker"]
    Retrieval["Index and retrieval<br/>full-text + vectors + rank fusion"]
    Providers["Optional embedding and chat providers<br/>or deterministic local mock"]
    Review["Human review<br/>edit, approve, reject, escalate"]
    Telemetry["Usage and trace records<br/>latency, tokens, cost"]

    Browser --> API
    API --> DB
    API --> Queue
    Queue --> Worker
    Worker --> Retrieval
    Retrieval <--> DB
    Retrieval --> Providers
    Worker --> Review
    Review --> API
    Worker --> Telemetry
    Telemetry --> DB
```

The API and worker are separate processes. Jobs are claimed with database locking and expiring leases, so work can be retried after a worker interruption. PostgreSQL row-level security and organization-scoped queries provide tenant boundaries. The frontend is built to `web/dist` and served by FastAPI.

### Request and answer flow

1. A public customer submits a question and contact email, or a staff member creates a ticket.
2. The API stores the ticket and enqueues a resolution job. The public endpoint returns receipt only, not ticket details.
3. The worker retrieves a bounded candidate set using full-text and/or pgvector search, then merges rankings; optional reranking can refine the results.
4. The answer generator returns structured claims with source identifiers and quotes. Validation checks that evidence belongs to a retrieved source and preserves relevant numeric, negative, and conditional details. An optional semantic verifier can add another check.
5. Insufficient evidence, a conflict, unsafe prompt-injection content, or a failed evidence check results in escalation rather than a customer-facing answer.
6. Staff can edit a draft and approve, reject, resolve, retry, or escalate the ticket. Actions are recorded in ticket history.

## Technology

- **API and worker:** Python 3.12, FastAPI, SQLAlchemy, psycopg
- **Database:** PostgreSQL 17 with pgvector; Alembic migrations; tenant row-level security
- **Web:** React, TypeScript, Vite, Playwright
- **Checks:** pytest, Ruff, frontend lint/build, Playwright, GitHub Actions
- **Inference:** Deterministic mock mode by default; optional compatible chat and embedding APIs or a local sentence-transformer model

The current application is Python/FastAPI. The earlier Node implementation in `src/`, `public/`, and `test/` is retained as a legacy prototype/reference; its `npm start` scripts are not the current application entry point.

## Run locally (Windows / PowerShell)

Prerequisites: Docker Desktop, Python 3.12, and Node.js/npm.

From the project root (`resolvedesk`):

```powershell
.\scripts\dev.ps1 setup
```

Setup creates the local Python environment, installs backend and frontend dependencies, builds the web app, starts the PostgreSQL/pgvector container, applies migrations, and seeds a synthetic demo workspace.

Open two terminals in the project root:

```powershell
.\scripts\dev.ps1 api
```

```powershell
.\scripts\dev.ps1 worker
```

Then open <http://127.0.0.1:8000>. The seed creates a local demo organization with an admin and an agent account; these synthetic demo accounts and their seeded password are for local use only. Do not reuse them outside a disposable development environment.

The Compose file starts PostgreSQL only. The API and worker run as local processes through `scripts/dev.ps1`.

### Developer commands

| Command | Purpose |
| --- | --- |
| `.\scripts\dev.ps1 setup` | Install dependencies, start the database, migrate, build, and seed local demo data |
| `.\scripts\dev.ps1 api` | Run the FastAPI app on `127.0.0.1:8000` |
| `.\scripts\dev.ps1 worker` | Run the background worker |
| `.\scripts\dev.ps1 test` | Initialize the isolated `rd_test` database, then run Ruff and pytest |
| `.\scripts\dev.ps1 browser` | Initialize the isolated `rd_browser` database and run Playwright |
| `.\scripts\dev.ps1 build` | Run frontend lint and production build |
| `.\scripts\dev.ps1 bench` | Run the local synthetic retrieval/queue benchmark against `rd_bench` |
| `.\scripts\dev.ps1 lab` | Run the deterministic evaluation lab and write `evaluation.json` |
| `.\scripts\dev.ps1 stop` | Stop the local PostgreSQL container |

Tests and browser checks use separate databases from the seeded demo database. The test command initializes `rd_test`; browser tests initialize `rd_browser`. Keep test data isolated and never point a test command at data you need to preserve.

## Inference configuration

Mock embeddings and mock generation are the defaults. Provider calls require explicit opt-in and are allowed only while using the development database. The settings model rejects live inference in isolated test, browser, benchmark, and lab contexts.

Settings use the `RD_` prefix. Relevant options include:

| Setting | Purpose |
| --- | --- |
| `RD_DB` | Local database role: `rd_dev`, `rd_test`, `rd_browser`, or `rd_bench` |
| `RD_EMBEDDING` | `mock`, `compatible`, or `local` |
| `RD_EMBED_URL`, `RD_EMBED_KEY`, `RD_EMBED_MODEL` | Compatible embedding endpoint settings |
| `RD_GENERATION` | `mock` or `compatible` |
| `RD_CHAT_URL`, `RD_CHAT_KEY`, `RD_CHAT_MODEL` | Compatible chat endpoint settings |
| `RD_VERIFY` | `extractive` by default; `semantic` enables provider-backed claim verification |
| `RD_ALLOW_LIVE` | Explicit opt-in required for compatible providers |
| `RD_DIMENSIONS`, `RD_REVISION` | Embedding index compatibility settings |
| `RD_DAILY_CALLS` | Daily provider-call budget |
| `RD_EMBED_USD`, `RD_INPUT_USD`, `RD_OUTPUT_USD` | Optional per-million-token price rates for cost estimates |

Set provider credentials through a secure, local environment mechanism. Never commit keys, `.env` files, or real customer data. Compatible endpoints must use HTTPS or localhost. Switching embedding model, dimensions, or revision changes the index identity; reindex documents before relying on retrieval with the new index.

## Evaluation and measured results

### Current local retrieval benchmark

`docs/benchmark.json` contains a local synthetic benchmark: 500 chunks, 55 query operations per strategy (5 warm-up operations followed by 50 measured samples), one client, mock hash embeddings, Python 3.12, PostgreSQL 17.12, and pgvector 1.0.0. The reported search latency is:

| Search strategy | p50 | p95 |
| --- | ---: | ---: |
| Lexical | 15.911 ms | 28.259 ms |
| Semantic | 9.363 ms | 20.498 ms |
| Hybrid | 32.040 ms | 72.300 ms |
| Reranked | 31.237 ms | 98.287 ms |

The same report measured queue claim-and-finish at p50 **61.779 ms** and p95 **184.061 ms**. These figures describe a small, single-client local synthetic run; they are not production capacity or hosted-provider latency guarantees. Re-run `.\scripts\dev.ps1 bench` on the target environment before comparing performance.

### Historical real-LLM evaluation (legacy implementation)

A single reviewed 36-case sample evaluation of the earlier Node-based RAG implementation reported **34/36 correct outcomes** and **zero unsupported answers**. Its p95 was **3.201 seconds excluding** deliberate rate-limit waits and **12.785 seconds including** those waits. This is a historical result, not a result for the current Python implementation, and is not a guarantee of future performance. The previous overlapping 30-case evaluation is documented in [`docs/legacy.md`](docs/legacy.md).

The current lab runner is a deterministic, synthetic evaluation path. It evaluates lexical, semantic, hybrid, and reranked retrieval against separate calibration/evaluation fixtures and writes case-level results, retrieval metrics, and evidence checks to the requested output file. For a held-out evaluation report, inspect its labels and run it only against the synthetic lab data; do not treat mock-mode scores as real-provider quality results.

## Repository map

```text
desk/                    FastAPI app, auth, tickets, indexing, RAG, worker, evaluation
migrations/              Versioned Alembic database migrations
web/                     React + TypeScript frontend and Playwright tests
tests/                   Python API, retrieval, security, and workflow tests
scripts/dev.ps1          Local setup and developer command entry point
compose.yaml             Local PostgreSQL + pgvector service
docs/benchmark.json      Recorded synthetic local benchmark
docs/legacy.md           Historical Node implementation notes and results
.github/workflows/ci.yml CI checks for backend, frontend, and browser tests
```

## Security and operational notes

- Session cookies are HTTP-only and same-site; unsafe requests require a CSRF token and the configured application origin.
- Passwords are hashed. Admin-only operations and tenant-scoped access are enforced by the API and PostgreSQL row-level security.
- Provider response bodies, SQL parameters, and customer content should not be written to logs.
- Public portal requests are rate limited; provider calls have a configurable daily budget.
- Configure HTTPS, production-grade secrets and database credentials, backups, shared rate limiting, alerting, and deployment-specific capacity controls before exposing this project to real users.
- Local demo credentials, database roles, and Compose defaults are development-only.

## License

No license file is currently included. Contact the repository owner before redistributing this project.
