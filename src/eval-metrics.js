export function nearestRank(values, percentile) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(percentile * sorted.length) - 1)];
}

export const MAX_LOW_RETRIEVAL_THRESHOLD = 0.30;

export function summarizeEvaluation(questions, results) {
  const byId = new Map(results.map(result => [result.id, result]));
  const sourceExpected = questions.filter(question => question.expectedSource !== null);
  const escalationExpected = questions.filter(question => question.expectedOutcome === 'escalate');
  const answerExpected = questions.filter(question => question.expectedOutcome === 'answer');
  const drafts = results.filter(result => typeof result.answer === 'string');
  const expectedAnswerDrafts = drafts.filter(result =>
    result.expectedOutcome === 'answer' && result.expectedSource !== null);
  const httpErrors = results.flatMap(result => result.httpErrors || []);
  const latenciesWithoutRateLimitMs = results.map(result =>
    Number.isFinite(result.latencyWithoutRateLimitMs) ? result.latencyWithoutRateLimitMs : result.latencyMs);
  const metrics = {
    total: results.length,
    retrievalHit: sourceExpected.filter(question => {
      const result = byId.get(question.id);
      return result && result.sources.some(source => source.title === question.expectedSource);
    }).length,
    retrievalDenominator: sourceExpected.length,
    correctEscalations: escalationExpected.filter(question => byId.get(question.id)?.actualOutcome === 'escalate').length,
    expectedEscalations: escalationExpected.length,
    correctAnswers: answerExpected.filter(question => {
      const result = byId.get(question.id);
      return result?.actualOutcome === 'answer' && result.citationsCorrect;
    }).length,
    wrongEscalations: answerExpected.filter(question => byId.get(question.id)?.actualOutcome === 'escalate').length,
    expectedAnswers: answerExpected.length,
    falseAnswers: escalationExpected.filter(question => byId.get(question.id)?.actualOutcome === 'answer').length,
    quoteCheckEscalations: results.filter(result =>
      result.actualOutcome === 'escalate' && result.decision === 'quote_check').length,
    citationCorrect: expectedAnswerDrafts.filter(result => result.citationsCorrect).length,
    citationDenominator: expectedAnswerDrafts.length,
    validCitationCases: drafts.filter(result => result.citationsValid).length,
    validCitationDenominator: drafts.length,
    apiErrorCases: results.filter(result => result.actualOutcome === 'api_error').length,
    runtimeErrorCases: results.filter(result => result.actualOutcome === 'runtime_error').length,
    httpErrorResponses: httpErrors.length,
    networkErrors: results.reduce((total, result) => total + (result.networkErrors || 0), 0),
    latenciesMs: {
      p50: nearestRank(results.map(result => result.latencyMs), 0.50),
      p95: nearestRank(results.map(result => result.latencyMs), 0.95)
    },
    latenciesWithoutRateLimitMs: {
      p50: nearestRank(latenciesWithoutRateLimitMs, 0.50),
      p95: nearestRank(latenciesWithoutRateLimitMs, 0.95)
    }
  };
  metrics.httpErrorsByStatus = httpErrors.reduce((counts, error) => {
    counts[error.status] = (counts[error.status] || 0) + 1;
    return counts;
  }, {});
  return metrics;
}

export function chooseRetrievalThreshold(calibration) {
  const relevantCases = calibration.filter(item => item.expectedSource !== null);
  const unrelatedCases = calibration.filter(item => item.expectedSource === null);
  if (!relevantCases.length || !unrelatedCases.length)
    throw new Error('Calibration needs both relevant-source and unrelated questions');

  let best = null;
  for (let step = 1; step <= MAX_LOW_RETRIEVAL_THRESHOLD * 100; step++) {
    const threshold = step / 100;
    const recall = relevantCases.filter(item => item.topScore >= threshold).length / relevantCases.length;
    const specificity = unrelatedCases.filter(item => item.topScore < threshold).length / unrelatedCases.length;
    const balancedAccuracy = (recall + specificity) / 2;
    const candidate = { threshold, recall, specificity, balancedAccuracy };
    if (!best || recall > best.recall ||
      (recall === best.recall && specificity > best.specificity) ||
      (recall === best.recall && specificity === best.specificity && threshold > best.threshold))
      best = candidate;
  }
  return best;
}
