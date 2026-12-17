/**
 * Time planning from ACTUAL session time (getTimeSnapshot: active seconds accumulated by M5),
 * never from model estimates. M5 already owns stage budgets (stageProgress.allocatedDurationSeconds)
 * and the hard modes (STAGE_BUDGET_EXCEEDED, CLOSING_SOON, TIME_EXPIRED); this adds:
 *   - a reserve for a graceful close,
 *   - per-question cost and fit (so a question is not started when it cannot be answered),
 *   - time pressure over the remaining HIGH-priority uncovered work,
 *   - a follow-up allowance under pressure (avoid excessive follow-ups).
 */
const SPEAKING_OVERHEAD_SECONDS = 25; // interviewer asks + transitions

const reserveFor = (totalSeconds) => Math.max(60, Math.min(180, Math.round(totalSeconds * 0.05)));

const initTimeBudget = ({ totalSeconds }) => {
  const total = Math.max(60, Number(totalSeconds) || 2700);
  return { totalSeconds: total, reservedWrapUpSeconds: reserveFor(total) };
};

/** Expected seconds a question will take: answer + thinking + speaking + half its follow-up budget. */
const questionCost = (q) =>
  (Number(q?.expectedResponseSeconds) || 120) +
  (Number(q?.thinkingAllowanceSeconds) || 15) +
  SPEAKING_OVERHEAD_SECONDS +
  0.5 * (Number(q?.followUpPolicy?.followUpBudgetSeconds ?? 90) || 0);

const usableSeconds = (timeSnapshot, budget) =>
  Math.max(0, (Number(timeSnapshot?.remainingSessionSeconds) || 0) - (budget?.reservedWrapUpSeconds || 0));

/** FIT: whole question incl. some follow-ups fits; TIGHT: the core answer fits; NO_FIT. */
const fitOf = (q, timeSnapshot, budget) => {
  const cost = questionCost(q);
  const usable = usableSeconds(timeSnapshot, budget);
  if (cost <= usable) return { fit: 'FIT', cost, usable };
  if (cost * 0.6 <= usable) return { fit: 'TIGHT', cost, usable };
  return { fit: 'NO_FIT', cost, usable };
};

/** Remaining HIGH-priority uncovered work relative to usable time (>1 = more work than time). */
const timePressure = ({ remainingHighValueQuestions, timeSnapshot, budget }) => {
  const usable = usableSeconds(timeSnapshot, budget);
  const need = remainingHighValueQuestions.reduce((sum, q) => sum + questionCost(q), 0);
  if (usable <= 0) return need > 0 ? 9.99 : 0;
  return Math.round((need / usable) * 100) / 100;
};

/**
 * Follow-ups the current question may still use (never more than the blueprint policy).
 * Under time pressure, a competency that already has evidence (and nothing incorrect to
 * probe) gives its time to uncovered high-priority competencies.
 */
const followUpAllowance = ({ policyMax, objective, pressure, otherHighPriorityNotStarted }) => {
  const max = Math.max(0, Number(policyMax) || 0);
  if (!objective) return { maxFollowUps: max, reasonCode: 'NO_OBJECTIVE' };
  const needsProbe = objective.status === 'NEEDS_FOLLOW_UP';
  if (needsProbe) return { maxFollowUps: max, reasonCode: 'PROBE_NEEDED' };
  if (pressure >= 1.2 && objective.answerCount >= 1) return { maxFollowUps: 0, reasonCode: 'TIME_PRESSURE' };
  if (pressure >= 1) return { maxFollowUps: Math.min(max, 1), reasonCode: 'TIME_PRESSURE_LIGHT' };
  if (objective.status === 'SUFFICIENT' && otherHighPriorityNotStarted) return { maxFollowUps: Math.min(max, 1), reasonCode: 'COVERAGE_SUFFICIENT' };
  return { maxFollowUps: max, reasonCode: 'POLICY' };
};

const TIME_CHECKPOINTS = [
  ['HALF_TIME', 0.5],
  ['THREE_QUARTER_TIME', 0.75],
];

/** Time thresholds crossed since the last check (each reported once). */
const crossedTimeCheckpoints = (timeSnapshot, passed = []) => {
  const total = Number(timeSnapshot?.totalDurationSeconds) || 0;
  if (!total) return [];
  const used = (Number(timeSnapshot.activeDurationSeconds) || 0) / total;
  const out = TIME_CHECKPOINTS.filter(([name, frac]) => used >= frac && !passed.includes(name)).map(([name]) => name);
  if (timeSnapshot.timeMode === 'CLOSING_SOON' && !passed.includes('CLOSING_SOON')) out.push('CLOSING_SOON');
  return out;
};

module.exports = { initTimeBudget, questionCost, fitOf, timePressure, followUpAllowance, crossedTimeCheckpoints, usableSeconds, reserveFor };
