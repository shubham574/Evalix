/**
 * Conversational-quality benchmark for Shristi's turn planner. SYNTHETIC DATA ONLY.
 *
 *   node scripts/benchmarks/conversation-quality-benchmark.js            # real Gemini calls (GEMINI_API_KEY)
 *   BENCH_CASES=react-01,auth-01 node scripts/benchmarks/conversation-quality-benchmark.js
 *
 * Runs every case in tests/fixtures/conversation-benchmark.json through the REAL planner and
 * the REAL deterministic policy (resolveAdaptiveDecision), then scores with transparent,
 * deterministic checks — no LLM-as-judge:
 *   intentAccuracy      planner intent in the case's acceptIntents
 *   actionAcceptance    FINAL (post-policy) action in acceptActions
 *   answerReference     reply mentions >=1 mustReference keyword (cases that define them)
 *   singleQuestionRate  reply contains at most one '?'
 *   leakageRate         reply mentions rubric/score/expected-evidence vocabulary
 *   fallbackRate        policy fell back to a canned deterministic reply
 * The case labels are hand-written and still need second-human review (see the fixture's
 * provenance field), so results are indicative. Costs a few cents per run.
 */
const { performance } = require('perf_hooks');
const path = require('path');
const env = require('../../config/env');
const dataset = require(path.join(__dirname, '../../tests/fixtures/conversation-benchmark.json'));
const { createInterviewerAgent } = require('../../modules/interview-orchestrator/conversation/interviewer.agent');
const { resolveAdaptiveDecision, computeAllowedActions } = require('../../modules/interview-orchestrator/adaptive/adaptive-engine');
const { createAnswerClassifier } = require('../../modules/interview-orchestrator/conversation/answer-classifier');

const LEAK = /\b(rubric|expected evidence|scor(e|ing)|rated you|evaluation criteria)\b/i;
const pct = (n, d) => (d ? +((100 * n) / d).toFixed(1) : null);
const stats = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const pick = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return s.length ? { n: s.length, p50: +pick(0.5).toFixed(0), p95: +pick(0.95).toFixed(0), max: +s[s.length - 1].toFixed(0) } : { n: 0 };
};

(async () => {
  if (!env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not set');
  const only = (process.env.BENCH_CASES || '').split(',').filter(Boolean);
  const cases = dataset.cases.filter((c) => !only.length || only.includes(c.id));
  const agent = createInterviewerAgent();
  const classifier = createAnswerClassifier();

  const rows = [];
  for (const c of cases) {
    const currentQuestion = { questionId: 'q_cur', competencyId: 'comp', questionText: c.question };
    const nextQuestionCandidate = { questionId: 'q_next', competencyId: 'comp', questionText: 'Tell me about a project you are proud of.' };
    const session = {
      sessionId: `bench_${c.id}`,
      status: 'IN_PROGRESS',
      currentStageId: 'stg',
      currentFollowUpCount: 0,
      practiceMode: 'REALISTIC_MOCK',
      askedQuestionIds: ['q_cur'],
      stageProgress: [{ stageId: 'stg' }],
      totalTurnCount: 3,
      activePrompt: { questionId: 'q_cur', text: c.question },
    };
    const followUpPolicy = { maxFollowUps: 2, allowedProbeTypes: ['DEEP_DIVE', 'TRADE_OFF', 'CLARIFICATION'] };
    const timeSnapshot = { timeMode: 'NORMAL', remainingSessionSeconds: 1500, remainingStageSeconds: 600 };
    const allowedActions = computeAllowedActions({ session, currentQuestion, nextQuestionCandidate, nextStageCandidate: null, followUpPolicy, timeSnapshot });
    const base = {
      blueprint: { interviewType: 'TECHNICAL', targetRole: 'Software Engineer', seniorityLevel: 'MID', competencies: [{ competencyId: 'comp', name: c.domain }], evaluationRubrics: [] },
      session, memory: null, currentStage: { stageId: 'stg', title: c.domain }, currentQuestion, nextQuestionCandidate,
      nextStageCandidate: null, followUpPolicy, timeSnapshot, allowedActions, candidateTranscript: c.utterance, requestId: `bench_${c.id}`,
    };

    const t0 = performance.now();
    const command = classifier.detectCommand(c.utterance);
    // Mirrors the runtime: strong commands (except clarification) skip the LLM.
    const usesPlanner = !(command && command.commandStrength === 'STRONG' && command.intent !== 'REQUEST_CLARIFICATION');
    const agentResult = usesPlanner ? await agent.planTurn({ ...base, commandHint: command?.intent || null }) : { ok: false, skipped: true };
    const ms = performance.now() - t0;
    const classification = agentResult.ok ? classifier.planToClassification(agentResult.plan) : command || classifier.heuristicFallbackClassify(c.utterance);
    const resolved = resolveAdaptiveDecision({ ...base, agentResult, classification, previousFollowUps: [] });
    const plannerIntent = agentResult.ok ? agentResult.plan.intent : `(${command?.intent || 'fallback'})`;
    const spoken = resolved.spokenResponse || '';
    const intentOk = agentResult.ok
      ? c.acceptIntents.includes(plannerIntent)
      : Boolean(command) && c.acceptIntents.some((i) => command.intent.endsWith(i) || command.intent === `REQUEST_${i}`);
    rows.push({
      id: c.id,
      domain: c.domain,
      latencyMs: usesPlanner ? Math.round(ms) : 0,
      usedPlanner: usesPlanner,
      plannerOk: Boolean(agentResult.ok),
      intent: plannerIntent,
      intentOk,
      action: resolved.action,
      actionOk: c.acceptActions.includes(resolved.action),
      referenceOk: c.mustReference?.length ? c.mustReference.some((k) => spoken.toLowerCase().includes(k)) : null,
      singleQuestion: (spoken.match(/\?/g) || []).length <= 1,
      leak: LEAK.test(spoken),
      fallback: Boolean(resolved.fallbackUsed),
      repaired: Boolean(resolved.repaired),
      spoken,
      error: agentResult.error || null,
    });
  }

  const n = rows.length;
  const refRows = rows.filter((r) => r.referenceOk !== null);
  const summary = {
    model: env.INTERVIEW_ORCHESTRATOR_MODEL || env.AI_EXTRACTION_MODEL,
    thinkingLevel: env.INTERVIEW_ORCHESTRATOR_THINKING_LEVEL || 'model default',
    cases: n,
    intentAccuracyPct: pct(rows.filter((r) => r.intentOk).length, n),
    actionAcceptancePct: pct(rows.filter((r) => r.actionOk).length, n),
    answerReferencePct: pct(refRows.filter((r) => r.referenceOk).length, refRows.length),
    singleQuestionPct: pct(rows.filter((r) => r.singleQuestion).length, n),
    leakagePct: pct(rows.filter((r) => r.leak).length, n),
    fallbackPct: pct(rows.filter((r) => r.fallback).length, n),
    plannerErrors: rows.filter((r) => r.usedPlanner && !r.plannerOk).length,
    plannerLatencyMs: stats(rows.filter((r) => r.usedPlanner).map((r) => r.latencyMs)),
  };
  console.log(JSON.stringify({ summary, rows }, null, 2));
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
