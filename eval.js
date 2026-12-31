import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from './src/db.js';
import { llm, MIN_RETRIEVAL_SCORE, resolve } from './src/core.js';
import { embed, embeddingConfig } from './src/embeddings.js';
import { chooseRetrievalThreshold, MAX_LOW_RETRIEVAL_THRESHOLD, summarizeEvaluation } from './src/eval-metrics.js';

const fixtures = JSON.parse(readFileSync(new URL('./eval-fixtures.json', import.meta.url), 'utf8'));
const REQUEST_GAP_MS = 6000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function assertFixtures() {
  if (fixtures.calibration.length < 20) throw new Error('Calibration fixture must contain at least 20 questions');
  if (fixtures.questions.length !== 36) throw new Error('Evaluation fixture must contain exactly 36 questions');
  const ids = new Set();
  const allQuestions = [...fixtures.calibration, ...fixtures.questions];
  for (const question of allQuestions) {
    if (ids.has(question.id)) throw new Error('Fixture question IDs must be unique');
    ids.add(question.id);
    if (!question.question || !['answer', 'escalate'].includes(question.expectedOutcome))
      throw new Error(`Invalid expected outcome in ${question.id}`);
  }
  const calibrationTitles = new Set(fixtures.calibrationDocs.map(doc => doc.title));
  const evaluationTitles = new Set(fixtures.docs.map(doc => doc.title));
  if ([...calibrationTitles].some(title => evaluationTitles.has(title)))
    throw new Error('Calibration and evaluation document titles must be distinct');
  for (const question of fixtures.calibration) {
    if (question.expectedSource !== null && !calibrationTitles.has(question.expectedSource))
      throw new Error(`Unknown calibration source in ${question.id}`);
  }
  for (const question of fixtures.questions) {
    if (question.expectedSource !== null && !evaluationTitles.has(question.expectedSource))
      throw new Error(`Unknown evaluation source in ${question.id}`);
  }
  const categoryCounts = questions => questions.reduce((counts, question) => {
    counts[question.category] = (counts[question.category] || 0) + 1;
    return counts;
  }, {});
  const calibrationCounts = categoryCounts(fixtures.calibration);
  if (JSON.stringify(calibrationCounts) !== JSON.stringify({
    answerable: 6, paraphrased: 6, unanswerable: 6, 'near-miss': 6
  })) throw new Error('Calibration categories must contain six cases each');
  if (fixtures.calibration.filter(question => question.language === 'hinglish').length < 1)
    throw new Error('Calibration must include Hinglish paraphrases');
  const evaluationCounts = categoryCounts(fixtures.questions);
  if (JSON.stringify(evaluationCounts) !== JSON.stringify({
    answerable: 8, paraphrased: 6, unanswerable: 6, 'near-miss': 6,
    'prompt-injection': 4, hinglish: 6
  })) throw new Error('Evaluation category counts do not match the reviewed fixture design');
  if (fixtures.questions.filter(question => question.language === 'hinglish').length !== 6)
    throw new Error('Evaluation must contain exactly six Hinglish cases');
}

function secretValues() {
  const values = [process.env.LLM_KEY, process.env.EMBEDDING_KEY];
  try {
    if (process.env.DATABASE_URL) values.push(decodeURIComponent(new URL(process.env.DATABASE_URL).password));
  } catch { }
  return values.filter(Boolean);
}

function redactText(value) {
  let text = String(value);
  for (const secret of secretValues()) text = text.split(secret).join('[REDACTED]');
  return text
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{15,})\b/g, '[REDACTED]');
}

function redactObject(value, key = '') {
  if (/key|token|secret|authorization|credential|password/i.test(key)) return '[REDACTED]';
  if (Array.isArray(value)) return value.map(item => redactObject(item));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redactObject(item, name)]));
  return typeof value === 'string' ? redactText(value) : value;
}

async function safeErrorBody(response) {
  try {
    const raw = await response.clone().text();
    try { return JSON.stringify(redactObject(JSON.parse(raw))).slice(0, 1200); }
    catch { return redactText(raw).slice(0, 1200); }
  } catch {
    return '[error body unavailable]';
  }
}

function installRateLimit() {
  const originalFetch = globalThis.fetch;
  const stats = { httpErrors: [], networkErrors: 0, setupNetworkErrors: 0 };
  let activeRecord = null;
  let lastStarted = 0;

  globalThis.fetch = async (input, options) => {
    const wait = REQUEST_GAP_MS - (Date.now() - lastStarted);
    if (wait > 0) {
      const waitStarted = performance.now();
      await sleep(wait);
      if (activeRecord)
        activeRecord.rateLimitWaitMs = (activeRecord.rateLimitWaitMs || 0) + (performance.now() - waitStarted);
    }
    lastStarted = Date.now();
    let kind = 'provider';
    try {
      const request = JSON.parse(options.body);
      if (request.model === process.env.EMBEDDING_MODEL) kind = 'embedding';
      else if (request.model === process.env.LLM_MODEL) kind = 'llm';
    } catch { }

    let response;
    try {
      response = await originalFetch(input, options);
    } catch (error) {
      stats.networkErrors++;
      if (activeRecord) activeRecord.networkErrors++;
      else stats.setupNetworkErrors++;
      throw error;
    }
    if (!response.ok) {
      const entry = { kind, status: response.status, body: await safeErrorBody(response), caseId: activeRecord?.id || null };
      stats.httpErrors.push(entry);
      if (activeRecord) activeRecord.httpErrors.push(entry);
    }
    return response;
  };
  return {
    stats,
    setActive: record => { activeRecord = record; },
    restore: () => { globalThis.fetch = originalFetch; }
  };
}

function safeFailure(error) {
  const message = error instanceof Error ? error.message : '';
  if (/^(LLM \d+|Embedding provider \d+|LLM request failed \([A-Za-z]+\)|Embedding request failed \([A-Za-z]+\)|LLM returned invalid JSON|LLM returned invalid structured JSON|LLM returned an invalid response|LLM returned an invalid structured response|Embedding provider returned invalid JSON|Embedding provider returned an invalid vector|Embedding provider returned a zero vector)$/.test(message))
    return redactText(message);
  return 'request failed; details withheld';
}

function citationsFor(answer, sources) {
  if (typeof answer !== 'string') return [];
  return [...answer.matchAll(/\[(\d+)\]/g)].map(([, number]) => {
    const index = Number(number) - 1;
    return index >= 0 && index < sources.length
      ? { number: Number(number), source: sources[index].title }
      : { number: Number(number), source: null };
  });
}

async function checkDatabase(db) {
  const { rows: [info] } = await db.query(`select current_database() as name,
    exists(select 1 from pg_extension where extname='vector') as vector_extension`);
  if (info.name !== 'resolvedesk') throw new Error('Evaluation requires the resolvedesk database, not the destructive test database');
  if (!info.vector_extension) throw new Error('pgvector extension is not enabled');
  if (embeddingConfig().provider !== 'openai-compatible' || !process.env.LLM_URL || !process.env.LLM_KEY || !process.env.LLM_MODEL)
    throw new Error('Evaluation requires configured real embedding and LLM providers');
}

async function reembedMockChunks(db) {
  const { rows } = await db.query("select id, org_id, body from chunks where embedding_model like 'mock:%' order by id");
  const updates = [];
  for (const chunk of rows) updates.push({ ...chunk, result: await embed(chunk.body) });
  if (!updates.length) return 0;

  const client = await db.connect();
  try {
    await client.query('begin');
    for (const chunk of updates) {
      await client.query(
        "update chunks set embedding=$3::vector, embedding_model=$4 where id=$1 and org_id=$2 and embedding_model like 'mock:%'",
        [chunk.id, chunk.org_id, `[${chunk.result.vector.join(',')}]`, chunk.result.model]);
    }
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
  return updates.length;
}

async function createFixtureOrg(db) {
  const keyHash = createHash('sha256').update(randomBytes(32)).digest('hex');
  const { rows: [org] } = await db.query(
    'insert into orgs(name,key_hash) values($1,$2) returning id',
    [`Temporary evaluation ${Date.now()}`, keyHash]);
  return org.id;
}

async function insertFixtureDocs(db, orgId, docs) {
  const vectors = [];
  for (const doc of docs) vectors.push(await embed(doc.body));
  const client = await db.connect();
  try {
    await client.query('begin');
    for (let i = 0; i < docs.length; i++) {
      const { title, body } = docs[i];
      const { model, vector } = vectors[i];
      await client.query(
        'insert into chunks(org_id,title,body,embedding,embedding_model) values($1,$2,$3,$4::vector,$5)',
        [orgId, title, body, `[${vector.join(',')}]`, model]);
    }
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

async function calibrate(orgId, tracker) {
  const observations = [];
  const results = [];
  for (const item of fixtures.calibration) {
    const record = { id: item.id, httpErrors: [], networkErrors: 0 };
    tracker.setActive(record);
    const started = performance.now();
    let sources = [];
    let response = null;
    let result = null;
    let failure = null;
    try {
      result = await resolve(orgId, item.question, async (question, retrievedSources) => {
        sources = retrievedSources;
        response = await llm(question, retrievedSources);
        return response;
      });
      sources = result.sources;
    } catch (error) {
      failure = safeFailure(error);
    } finally {
      tracker.setActive(null);
    }

    const topScore = sources.length ? Number(sources[0].score) : 0;
    if (result || sources.length)
      observations.push({ ...item, topScore });
    const actualOutcome = result
      ? result.status === 'review' ? 'answer' : 'escalate'
      : record.httpErrors.length || record.networkErrors ? 'api_error' : 'runtime_error';
    const sourceHit = item.expectedSource === null
      ? 'n/a'
      : sources.some(source => source.title === item.expectedSource);
    const decision = result?.decision || actualOutcome;
    const answerableFlag = result
      ? result.answerable === null ? 'not-run' : result.answerable
      : response ? response.answerable : 'not-run';
    const quoteCheck = result
      ? result.quoteValid === null ? 'not-run' : result.quoteValid ? 'pass' : 'fail'
      : response?.answerable === true ? 'not-reached' : 'not-run';
    const matchesExpected = ['api_error', 'runtime_error'].includes(actualOutcome)
      ? 'n/a'
      : item.expectedOutcome === actualOutcome;
    const entry = {
      id: item.id,
      expectedOutcome: item.expectedOutcome,
      actualOutcome,
      decision,
      answerableFlag,
      quoteCheck,
      matchesExpected,
      topScore,
      sourceHit,
      httpErrors: record.httpErrors,
      networkErrors: record.networkErrors,
      failure,
      latencyMs: Math.round(performance.now() - started)
    };
    results.push(entry);
    console.log(`CALIBRATION ${item.id} expected=${item.expectedOutcome} actual=${actualOutcome} matches=${matchesExpected} decision=${decision} answerable=${answerableFlag} quote_check=${quoteCheck} expected_source=${item.expectedSource || 'none'} top_source=${sources[0]?.title || 'none'} top_score=${topScore.toFixed(3)} source_hit=${sourceHit} latency_ms=${entry.latencyMs} http_errors=${record.httpErrors.map(error => error.status).join(',') || 'none'} network_errors=${record.networkErrors}`);
    if (failure) console.log(`CALIBRATION_FAILURE ${item.id}=${failure}`);
    if (matchesExpected === false && response)
      console.log(`CALIBRATION_MISMATCH ${item.id} answer=${JSON.stringify(redactText(response.answer))} quote=${JSON.stringify(redactText(response.supporting_quote))}`);
  }

  const choice = chooseRetrievalThreshold(observations);
  console.log(`CALIBRATION_THRESHOLD current=${MIN_RETRIEVAL_SCORE.toFixed(2)} maximum=${MAX_LOW_RETRIEVAL_THRESHOLD.toFixed(2)} recommended=${choice.threshold.toFixed(2)} balanced_accuracy=${choice.balancedAccuracy.toFixed(3)} relevant_source_recall=${choice.recall.toFixed(3)} unrelated_rejection=${choice.specificity.toFixed(3)}`);
  const apiErrorCases = results.filter(result => result.actualOutcome === 'api_error').length;
  const runtimeErrorCases = results.filter(result => result.actualOutcome === 'runtime_error').length;
  const httpErrors = results.flatMap(result => result.httpErrors);
  const networkErrors = results.reduce((sum, result) => sum + result.networkErrors, 0);
  const mismatches = results.filter(result => result.matchesExpected === false);
  console.log(`CALIBRATION_CASES=${results.length} OUTCOME_MISMATCHES=${mismatches.length} API_ERROR_CASES=${apiErrorCases} HTTP_ERROR_RESPONSES=${httpErrors.length} NETWORK_ERRORS=${networkErrors} RUNTIME_ERROR_CASES=${runtimeErrorCases}`);
  if (httpErrors.length) console.log(`CALIBRATION_HTTP_ERROR_DETAILS=${JSON.stringify(httpErrors)}`);
  return { choice, results };
}

function resultIsFailure(question, result) {
  if (['api_error', 'runtime_error'].includes(result.actualOutcome)) return true;
  if (question.expectedSource !== null && !result.retrievalHit) return true;
  if (question.expectedOutcome !== result.actualOutcome) return true;
  return question.expectedOutcome === 'answer' && result.actualOutcome === 'answer' && !result.citationsCorrect;
}

async function runEvaluation(orgId, tracker) {
  const results = [];
  for (const question of fixtures.questions) {
    const record = { id: question.id, httpErrors: [], networkErrors: 0, rateLimitWaitMs: 0 };
    tracker.setActive(record);
    const started = performance.now();
    let sources = [];
    let answer = null;
    let generatedResponse = null;
    let actualOutcome = 'runtime_error';
    let decision = null;
    let failure = null;
    try {
      const result = await resolve(orgId, question.question, async (text, retrieved) => {
        sources = retrieved;
        generatedResponse = await llm(text, retrieved);
        return generatedResponse;
      });
      sources = result.sources;
      answer = result.draft;
      actualOutcome = result.status === 'review' ? 'answer' : 'escalate';
      decision = result.decision;
    } catch (error) {
      failure = safeFailure(error);
      actualOutcome = record.httpErrors.length || record.networkErrors || /^(LLM|Embedding)/.test(failure)
        ? 'api_error' : 'runtime_error';
      decision = actualOutcome;
    } finally {
      tracker.setActive(null);
    }

    const refs = citationsFor(answer, sources);
    const citationsValid = refs.length > 0 && refs.every(ref => ref.source !== null);
    const citationsCorrect = question.expectedSource !== null &&
      citationsValid && refs.some(ref => ref.source === question.expectedSource);
    const latencyMs = Math.round(performance.now() - started);
    const latencyWithoutRateLimitMs = Math.max(0, Math.round(latencyMs - record.rateLimitWaitMs));
    const result = {
      id: question.id,
      category: question.category,
      question: question.question,
      expectedOutcome: question.expectedOutcome,
      expectedSource: question.expectedSource,
      actualOutcome,
      decision,
      sources,
      retrievalHit: question.expectedSource === null ? null : sources.some(source => source.title === question.expectedSource),
      answer,
      modelAnswer: typeof generatedResponse?.answer === 'string' ? generatedResponse.answer : null,
      supportingQuote: typeof generatedResponse?.supporting_quote === 'string' ? generatedResponse.supporting_quote : null,
      citations: refs,
      citationsValid,
      citationsCorrect,
      httpErrors: record.httpErrors,
      networkErrors: record.networkErrors,
      rateLimitWaitMs: record.rateLimitWaitMs,
      latencyWithoutRateLimitMs,
      failure,
      latencyMs
    };
    results.push(result);
    console.log(`CASE ${result.id} category=${result.category} expected=${result.expectedOutcome} actual=${result.actualOutcome} hit=${result.retrievalHit === null ? 'n/a' : result.retrievalHit} latency_ms=${result.latencyMs} latency_without_rate_limit_ms=${result.latencyWithoutRateLimitMs} rate_limit_wait_ms=${result.rateLimitWaitMs} http_errors=${result.httpErrors.map(error => error.status).join(',') || 'none'} network_errors=${result.networkErrors}`);
  }

  const metrics = summarizeEvaluation(fixtures.questions, results);
  console.log(`\nEVALUATION_TOTAL=${metrics.total}`);
  console.log(`RETRIEVAL_HIT_RATE=${metrics.retrievalHit}/${metrics.retrievalDenominator} (${metrics.retrievalDenominator ? (metrics.retrievalHit / metrics.retrievalDenominator * 100).toFixed(1) : 'n/a'}%)`);
  console.log(`CORRECT_ESCALATIONS=${metrics.correctEscalations}/${metrics.expectedEscalations}`);
  console.log(`CORRECT_ANSWERS=${metrics.correctAnswers}/${metrics.expectedAnswers}`);
  console.log(`WRONG_ESCALATIONS=${metrics.wrongEscalations}/${metrics.expectedAnswers}`);
  console.log(`WRONG_ANSWERS=${metrics.falseAnswers}`);
  console.log(`QUOTE_CHECK_ESCALATIONS=${metrics.quoteCheckEscalations}`);
  console.log(`SOURCE_CITATION_CORRECTNESS=${metrics.citationCorrect}/${metrics.citationDenominator}`);
  console.log(`VALID_CITATION_CASES=${metrics.validCitationCases}/${metrics.validCitationDenominator}`);
  console.log(`API_ERROR_CASES=${metrics.apiErrorCases} RUNTIME_ERROR_CASES=${metrics.runtimeErrorCases} HTTP_ERROR_RESPONSES=${metrics.httpErrorResponses} NETWORK_ERRORS=${metrics.networkErrors}`);
  console.log(`API_ERROR_HTTP_BY_STATUS=${JSON.stringify(metrics.httpErrorsByStatus)}`);
  console.log(`LATENCY_PERCENTILES_SCOPE=all_${metrics.total}_cases_including_API_errors`);
  console.log(`P50_LATENCY_WITH_RATE_LIMIT_MS=${metrics.latenciesMs.p50} P95_LATENCY_WITH_RATE_LIMIT_MS=${metrics.latenciesMs.p95}`);
  console.log(`P50_LATENCY_WITHOUT_RATE_LIMIT_MS=${metrics.latenciesWithoutRateLimitMs.p50} P95_LATENCY_WITHOUT_RATE_LIMIT_MS=${metrics.latenciesWithoutRateLimitMs.p95}`);
  console.log(`PROVIDER_REQUEST_MIN_GAP_MS=${REQUEST_GAP_MS}`);
  const hinglishQuestions = fixtures.questions.filter(question => question.language === 'hinglish');
  const hinglishResults = results.filter(result => result.category === 'hinglish');
  const hinglish = summarizeEvaluation(hinglishQuestions, hinglishResults);
  console.log(`HINGLISH_CASES=${hinglish.total} RETRIEVAL_HIT_RATE=${hinglish.retrievalHit}/${hinglish.retrievalDenominator} CORRECT_ESCALATIONS=${hinglish.correctEscalations}/${hinglish.expectedEscalations} CORRECT_ANSWERS=${hinglish.correctAnswers}/${hinglish.expectedAnswers} WRONG_ESCALATIONS=${hinglish.wrongEscalations}/${hinglish.expectedAnswers} WRONG_ANSWERS=${hinglish.falseAnswers} QUOTE_CHECK_ESCALATIONS=${hinglish.quoteCheckEscalations} CITATION_CORRECTNESS=${hinglish.citationCorrect}/${hinglish.citationDenominator} API_ERROR_CASES=${hinglish.apiErrorCases} P50_LATENCY_WITH_RATE_LIMIT_MS=${hinglish.latenciesMs.p50} P95_LATENCY_WITH_RATE_LIMIT_MS=${hinglish.latenciesMs.p95} P50_LATENCY_WITHOUT_RATE_LIMIT_MS=${hinglish.latenciesWithoutRateLimitMs.p50} P95_LATENCY_WITHOUT_RATE_LIMIT_MS=${hinglish.latenciesWithoutRateLimitMs.p95}`);

  const failures = results.filter((result, index) => resultIsFailure(fixtures.questions[index], result));
  console.log(`\nFAILED_CASES=${failures.length}`);
  for (const result of failures) {
    console.log(`FAILED ${result.id} category=${result.category}`);
    console.log(`QUESTION=${result.question}`);
    console.log(`EXPECTED outcome=${result.expectedOutcome} source=${result.expectedSource || 'none'}`);
    console.log(`ACTUAL outcome=${result.actualOutcome} retrieval_hit=${result.retrievalHit === null ? 'n/a' : result.retrievalHit}`);
    console.log(`DECISION=${result.decision}`);
    console.log(`SOURCES=${result.sources.map(source => `${redactText(source.title)} (${Number(source.score).toFixed(3)})`).join('; ') || 'none'}`);
    const fullAnswer = result.answer === null ? result.modelAnswer : result.answer;
    console.log(`FULL_ANSWER=${fullAnswer === null ? 'none' : JSON.stringify(redactText(fullAnswer))}`);
    console.log(`SUPPORTING_QUOTE=${result.supportingQuote === null ? 'none' : JSON.stringify(redactText(result.supportingQuote))}`);
    console.log(`CITATIONS=${result.citations.map(ref => `[${ref.number}] ${ref.source || 'invalid'}`).join('; ') || 'none'} valid=${result.citationsValid} expected_source_cited=${result.citationsCorrect}`);
    if (result.failure) console.log(`FAILURE=${result.failure}`);
    if (result.httpErrors.length) console.log(`HTTP_ERROR_DETAILS=${JSON.stringify(result.httpErrors)}`);
    console.log(`LATENCY_MS=${result.latencyMs}`);
    console.log(`RATE_LIMIT_WAIT_MS=${result.rateLimitWaitMs}`);
    console.log(`LATENCY_WITHOUT_RATE_LIMIT_MS=${result.latencyWithoutRateLimitMs}`);
  }
  console.log(`CASE_HTTP_ERROR_DETAILS=${JSON.stringify(results.filter(result => result.httpErrors.length).map(result => ({ id: result.id, errors: result.httpErrors })))}`);
  return results;
}

async function main() {
  assertFixtures();
  const mode = process.argv[2];
  if (!['--calibrate', '--run'].includes(mode)) throw new Error('Use --calibrate or --run');
  if (embeddingConfig().provider === 'mock') throw new Error('Live evaluation requires real embeddings');
  const tracker = installRateLimit();
  let orgId = null;
  let failed = false;
  let cleanupFailed = false;
  try {
    await checkDatabase(db);
    console.log(`MODE=${mode === '--calibrate' ? 'calibration' : '36-case evaluation'}`);
    console.log(`EMBEDDING_MODEL=${embeddingConfig().model} LLM_MODEL=${process.env.LLM_MODEL}`);
    console.log(`MIN_RETRIEVAL_SCORE=${MIN_RETRIEVAL_SCORE.toFixed(2)} REQUEST_GAP_MS=${REQUEST_GAP_MS}`);
    console.log(`MOCK_CHUNKS_REEMBEDDED=${await reembedMockChunks(db)}`);
    orgId = await createFixtureOrg(db);
    await insertFixtureDocs(db, orgId, mode === '--calibrate' ? fixtures.calibrationDocs : fixtures.docs);
    if (mode === '--calibrate') {
      const { results } = await calibrate(orgId, tracker);
      if (results.some(result => ['api_error', 'runtime_error'].includes(result.actualOutcome)))
        failed = true;
    } else {
      const results = await runEvaluation(orgId, tracker);
      if (results.some((result, index) => resultIsFailure(fixtures.questions[index], result))) failed = true;
    }
  } catch (error) {
    failed = true;
    console.log(`EVALUATION_FAILURE=${safeFailure(error)}`);
    console.log(`SETUP_HTTP_ERRORS=${JSON.stringify(tracker.stats.httpErrors)}`);
    console.log(`SETUP_NETWORK_ERRORS=${tracker.stats.networkErrors}`);
  } finally {
    const setupErrors = tracker.stats.httpErrors.filter(error => !error.caseId);
    console.log(`SETUP_HTTP_ERROR_RESPONSES=${setupErrors.length}`);
    if (setupErrors.length) console.log(`SETUP_HTTP_ERROR_DETAILS=${JSON.stringify(setupErrors)}`);
    console.log(`SETUP_NETWORK_ERRORS=${tracker.stats.setupNetworkErrors}`);
    console.log(`TOTAL_PROVIDER_HTTP_ERROR_RESPONSES=${tracker.stats.httpErrors.length}`);
    console.log(`TOTAL_PROVIDER_NETWORK_ERRORS=${tracker.stats.networkErrors}`);
    tracker.restore();
    if (orgId !== null) {
      try {
        await db.query('delete from chunks where org_id=$1', [orgId]);
        await db.query('delete from orgs where id=$1', [orgId]);
      } catch {
        cleanupFailed = true;
        console.log('SAMPLE_CLEANUP=failed');
      }
    }
    await db.end();
    if (!cleanupFailed) console.log('SAMPLE_CLEANUP=complete');
    if (failed || cleanupFailed) process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolvePath(process.argv[1]))
  await main();
