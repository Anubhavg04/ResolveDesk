# ResolveDesk
AI drafts support replies from your docs; a human approves. Weak matches are escalated.

## Run
Put `DATABASE_URL` and `TEST_DATABASE_URL` in the ignored `.env` file, targeting
`resolvedesk` and `resolvedesk_test` respectively. Also set `ADMIN_EMAIL` and
`ADMIN_PASSWORD` there; the initial admin password must be at least 12 characters.
Do not commit `.env`.

    DATABASE_URL=postgres://.../resolvedesk
    TEST_DATABASE_URL=postgres://.../resolvedesk_test

Then run:

    npm install
    npm run seed      # creates the first admin and prints the public form URL
    npm start         # http://localhost:3000
    npm run worker    # second terminal

Sign in at `/` using the organization code printed by `npm run seed`. Admins can add agents
from the UI. Agents can review tickets; only admins can upload help documents. Share the
printed `/support/<organization-code>` URL for the public ticket form. The form is limited to
five submissions per IP per minute and 20 tickets per organization per UTC day; it never
returns ticket details. A customer email is required and visible only to staff authenticated
for that organization. Approving a ticket does not send an email yet. Admins can upload text
or PDF documents (PDF files are limited to 5 MB); chunk writes are transactional.
Identical chunk text is stored only once per organization. A document can still yield
several distinct chunks with the same title; the ticket UI groups those excerpts under
one source title. PDF page-count footers such as `-- 1 of 1 --` are metadata and are
excluded from future chunks and displayed excerpts.
Admins can review each upload's title, chunk count and date, and delete it with confirmation.
Shared deduplicated chunks remain available while another document references them.
Existing chunks are migrated as one document per organization and title; their displayed
date is the migration date because the original upload timestamp was not recorded.
The Agents view lists existing agent accounts for the signed-in organization.
Set `NODE_ENV=production` and serve the app over HTTPS to enable the session cookie's
`Secure` attribute.

`TRUST_PROXY_HOPS` defaults to `0` (do not trust forwarded headers). Set it to the exact
number of trusted reverse-proxy hops only when the app is reachable exclusively through
those proxies; accepted values are integers from 0 to 10. The setting controls Express's
client IP detection and therefore the public form's per-IP rate limit.

Real LLM: set LLM_URL (OpenAI-compatible chat completions URL), LLM_KEY, LLM_MODEL. Without them it runs in mock mode.
`npm test` loads `.env`, validates `TEST_DATABASE_URL` names `resolvedesk_test`, and forces the
test process to use it; test setup truncates tables.
`LLM_TIMEOUT_MS` sets the per-request timeout (default 45000 ms). HTTP 429 and 503
responses are retried twice with 1-second and 2-second backoffs; the worker's stale-job
window is calculated to exceed the full request/retry budget.
Staff can edit a draft while its ticket is awaiting review. `/metrics` shows organization-
scoped token totals and latency percentiles. To report LLM cost, set both
`LLM_INPUT_COST_PER_1M` and `LLM_OUTPUT_COST_PER_1M` to your provider's rates per million
tokens in USD; otherwise cost is shown as not configured. Cost rates are not estimated or
inferred. The page reports how many completed tickets have recorded versus unrecorded cost;
historical tickets are not repriced when rates are added later.

## Not production ready yet
In-memory login/public-form rate limits are per-process and should be replaced by a shared
limiter for multi-instance deployment. No CI, Docker or formal versioned migrations yet.

PostgreSQL must have the pgvector extension available; `schema.sql` enables it and adds
embedding columns. Embeddings default to deterministic mock mode. To use an OpenAI-compatible
embedding endpoint, set `EMBEDDING_PROVIDER=openai-compatible`, `EMBEDDING_MODEL`,
`EMBEDDING_URL` (defaults to the OpenAI embeddings URL), and optionally `EMBEDDING_KEY`.
Changing the embedding provider or model requires re-ingesting documents. The LLM returns a
structured JSON answer with a source number and verbatim supporting quote. Drafts cite sources
as `[n]`; the worker escalates when the low retrieval gate rejects a clearly unrelated question,
the model marks it unanswerable, or the quote is absent from the cited source.

## Evaluation
`eval-fixtures.json` has a 24-case calibration set and a 36-case evaluation set with distinct
sample corpora. Calibration covers answerable, paraphrased (including Hinglish), unanswerable,
and near-miss questions. Its retrieval gate is capped at 0.30 and is tuned only to retain
questions with an expected relevant source while rejecting clearly unrelated questions; the
LLM handles answerability and evidence checks. Calibration runs the real LLM for cases that pass
the retrieval gate, reports the deciding gate per case, and counts API errors separately.
Review all evaluation labels before running `npm run eval`; the six Hinglish cases are reported
separately. Both scripts require real
provider settings and `DATABASE_URL` pointing to `resolvedesk`, create and remove a temporary
sample organization, and wait at least six seconds between provider requests. Evaluation
reports API errors separately and includes failed-request latency in its p50/p95 calculations,
both with the measured rate-limit wait and with that wait subtracted.

### Previous 30-case results — not an independent evaluation
The prior run reported retrieval hits 26/26, correct escalations 8/12, wrong escalations 8/18,
expected-source citation correctness 10/10, valid citations 14/16, zero API errors, p50 latency
9,428 ms, and p95 latency 12,192 ms. It had 12 outcome failures. These are historical results,
not independent validation: the calibration and test sets overlapped in meaning:

- `cal-04` and `unans-01` both ask for the CEO's car color.
- `cal-05` and `near-01` both ask whether an approved refund can go to another card.
- `cal-06` and `near-02` both ask whether pending transactions earn interest.

The 0.55 threshold was therefore tuned on meanings represented in the test set. Treat those
metrics as exploratory; they do not validate the replacement fixture. The replacement uses
separate calibration and evaluation corpora. Its labels were reviewed before its single
36-case run, which produced 34/36 correct outcomes and zero unsupported answers. p95 latency
was 12,785 ms including the deliberate rate-limit waits and 3,201 ms with those waits subtracted.
