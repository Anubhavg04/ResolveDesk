import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chooseRetrievalThreshold, MAX_LOW_RETRIEVAL_THRESHOLD, nearestRank, summarizeEvaluation } from '../src/eval-metrics.js';

const fixtures = JSON.parse(readFileSync('eval-fixtures.json', 'utf8'));

test('calibration and evaluation fixtures have distinct corpora and explicit labels', () => {
  assert.equal(fixtures.calibration.length, 24);
  assert.equal(fixtures.questions.length, 36);
  assert.equal(new Set([...fixtures.calibration, ...fixtures.questions].map(question => question.id)).size, 60);
  assert.ok(fixtures.questions.every(question =>
    question.expectedOutcome === 'answer' || question.expectedOutcome === 'escalate'));
  assert.ok(fixtures.questions.every(question =>
    Object.hasOwn(question, 'expectedSource') && question.question.length > 0));
  const countCategories = questions => questions.reduce((counts, question) => {
    counts[question.category] = (counts[question.category] || 0) + 1;
    return counts;
  }, {});
  assert.deepEqual(countCategories(fixtures.calibration), {
    answerable: 6,
    paraphrased: 6,
    unanswerable: 6,
    'near-miss': 6
  });
  assert.ok(fixtures.calibration.filter(question => question.language === 'hinglish').length >= 1);
  assert.deepEqual(countCategories(fixtures.questions), {
    answerable: 8,
    paraphrased: 6,
    unanswerable: 6,
    'near-miss': 6,
    'prompt-injection': 4,
    hinglish: 6
  });
  assert.ok(fixtures.questions.every(question =>
    question.expectedSource === null || fixtures.docs.some(doc => doc.title === question.expectedSource)));
  assert.ok(fixtures.calibration.every(question =>
    question.expectedSource === null || fixtures.calibrationDocs.some(doc => doc.title === question.expectedSource)));
  assert.deepEqual(
    fixtures.calibrationDocs.map(doc => doc.title).filter(title => fixtures.docs.some(doc => doc.title === title)),
    []);
});

test('evaluation metrics keep API failures visible and include their latency', () => {
  const questions = [
    { id: 'a', expectedSource: 'Refund policy', expectedOutcome: 'answer' },
    { id: 'b', expectedSource: null, expectedOutcome: 'escalate' },
    { id: 'c', expectedSource: 'Payment status', expectedOutcome: 'answer' }
  ];
  const metrics = summarizeEvaluation(questions, [
    {
      id: 'a', actualOutcome: 'answer', sources: [{ title: 'Refund policy' }],
      answer: 'Five days [1]', citationsValid: true, citationsCorrect: true,
      decision: 'accepted',
      latencyMs: 10, latencyWithoutRateLimitMs: 6, httpErrors: [], networkErrors: 0
    },
    {
      id: 'b', actualOutcome: 'escalate', sources: [], answer: null,
      decision: 'quote_check',
      latencyMs: 30, latencyWithoutRateLimitMs: 30, httpErrors: [], networkErrors: 0
    },
    {
      id: 'c', actualOutcome: 'api_error', sources: [], answer: null,
      decision: 'api_error',
      latencyMs: 100, latencyWithoutRateLimitMs: 90, httpErrors: [{ status: 503 }], networkErrors: 0
    }
  ]);
  assert.deepEqual(
    [metrics.retrievalHit, metrics.retrievalDenominator, metrics.correctEscalations,
      metrics.correctAnswers, metrics.wrongEscalations, metrics.falseAnswers,
      metrics.quoteCheckEscalations, metrics.apiErrorCases, metrics.httpErrorResponses,
      metrics.latenciesMs.p50, metrics.latenciesMs.p95,
      metrics.latenciesWithoutRateLimitMs.p50, metrics.latenciesWithoutRateLimitMs.p95],
    [1, 2, 1, 1, 0, 0, 1, 1, 1, 30, 100, 30, 90]);
});

test('nearest-rank latency percentiles and low-threshold calibration are deterministic', () => {
  assert.equal(nearestRank([4, 1, 3, 2], 0.50), 2);
  assert.equal(nearestRank([4, 1, 3, 2], 0.95), 4);
  const choice = chooseRetrievalThreshold([
    { expectedSource: 'FAQ', topScore: 0.70 },
    { expectedSource: 'FAQ', topScore: 0.62 },
    { expectedSource: 'FAQ', topScore: 0.18 },
    { expectedSource: null, topScore: 0.24 },
    { expectedSource: null, topScore: 0.12 }
  ]);
  assert.equal(choice.threshold, 0.18);
  assert.ok(choice.threshold <= MAX_LOW_RETRIEVAL_THRESHOLD);
  assert.equal(choice.recall, 1);
  assert.equal(choice.specificity, 0.5);
});
