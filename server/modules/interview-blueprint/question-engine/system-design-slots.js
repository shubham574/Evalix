const {
  SYSTEM_DESIGN_AREAS,
  SYSTEM_DESIGN_TEMPLATE_VERSION,
  getDesignArea,
  isSystemDesignStageType,
  selectDesignProblem,
} = require('../templates/system-design.template');

const MIN_RESPONSE_SECONDS = 90;
const MAX_RESPONSE_SECONDS = 150;
const MIN_FOLLOW_UP_SECONDS = 30;
const MAX_FOLLOW_UP_SECONDS = 60;

const PRIORITY_RANK = { HIGH: 2, MEDIUM: 1, LOW: 0 };

/**
 * Fit design areas into one stage's time budget. HIGH-priority areas are kept first;
 * an area that does not fit is folded into its host question when it declares `foldInto`.
 */
const fitAreasToStage = (stage, areas) => {
  // Fit strictly inside the stage duration (no reliance on validator tolerance).
  const perAreaSeconds = (count) => Math.floor(stage.durationSeconds / count);
  const sorted = [...areas].sort((a, b) => (PRIORITY_RANK[b.priority] || 0) - (PRIORITY_RANK[a.priority] || 0));

  let kept = [];
  for (let count = sorted.length; count >= 1; count -= 1) {
    if (perAreaSeconds(count) >= MIN_RESPONSE_SECONDS + MIN_FOLLOW_UP_SECONDS) {
      kept = sorted.slice(0, count);
      break;
    }
  }
  // Preserve interview order (template order) among kept areas.
  const keptSet = new Set(kept.map((a) => a.area));
  const ordered = areas.filter((a) => keptSet.has(a.area));
  const omitted = areas.filter((a) => !keptSet.has(a.area));

  const slotSeconds = ordered.length > 0 ? perAreaSeconds(ordered.length) : 0;
  let followUpBudgetSeconds = Math.max(
    MIN_FOLLOW_UP_SECONDS,
    Math.min(MAX_FOLLOW_UP_SECONDS, Math.floor(slotSeconds * 0.3))
  );
  if (slotSeconds - followUpBudgetSeconds < MIN_RESPONSE_SECONDS) {
    followUpBudgetSeconds = Math.max(MIN_FOLLOW_UP_SECONDS, slotSeconds - MIN_RESPONSE_SECONDS);
  }
  const expectedResponseSeconds = Math.min(MAX_RESPONSE_SECONDS, slotSeconds - followUpBudgetSeconds);

  return { ordered, omitted, expectedResponseSeconds, followUpBudgetSeconds };
};

/**
 * Build question slots for a SYSTEM_DESIGN blueprint. Returns { slots, warnings, designProblem }.
 * `nextQuestionNumber` keeps question ids unique alongside other slots.
 */
const buildSystemDesignSlots = ({
  stages = [],
  competencies = [],
  targetRole = 'Software Engineer',
  requirementNames = [],
  difficulty = 'INTERMEDIATE',
  nextQuestionNumber = 1,
}) => {
  const warnings = [];
  const designProblem = selectDesignProblem({ targetRole, requirementNames });
  const compByKey = new Map(competencies.filter((c) => c.designCompetencyKey).map((c) => [c.designCompetencyKey, c]));
  const slots = [];
  let qCounter = nextQuestionNumber;

  for (const stage of stages.filter((s) => isSystemDesignStageType(s.stageType))) {
    const stageAreas = SYSTEM_DESIGN_AREAS.filter((a) => a.stageType === stage.stageType);
    const { ordered, omitted, expectedResponseSeconds, followUpBudgetSeconds } = fitAreasToStage(stage, stageAreas);

    const foldsByHost = new Map();
    for (const area of omitted) {
      if (area.foldInto && ordered.some((a) => a.area === area.foldInto)) {
        if (!foldsByHost.has(area.foldInto)) foldsByHost.set(area.foldInto, []);
        foldsByHost.get(area.foldInto).push(area);
        warnings.push(`System design area ${area.area} folded into ${area.foldInto} to fit ${stage.stageId} budget`);
      } else {
        warnings.push(`System design area ${area.area} omitted: ${stage.stageId} budget too small`);
      }
    }

    for (const area of ordered) {
      const competency = compByKey.get(area.competencyKey);
      if (!competency) {
        warnings.push(`System design area ${area.area} skipped: competency ${area.competencyKey} missing from plan`);
        continue;
      }
      const folded = foldsByHost.get(area.area) || [];
      const qId = `Q_${String(qCounter++).padStart(3, '0')}`;
      const questionText = [area.question(designProblem), ...folded.map((f) => f.foldText)].join(' ');

      slots.push({
        questionKey: qId,
        questionId: qId,
        stageId: stage.stageId,
        questionType: 'SYSTEM_DESIGN',
        questionCategory: 'SYSTEM_DESIGN',
        consistencyClass: 'CORE_ASSESSMENT',
        competencyIds: [competency.competencyId],
        competencyName: competency.name,
        requirementIds: competency.sourceRequirementIds || [],
        candidateFactReferences: [],
        evidenceReferences: [],
        difficulty,
        priority: area.priority,
        expectedResponseSeconds,
        thinkingAllowanceSeconds: 30,
        followUpPolicy: {
          enabled: true,
          maxFollowUps: 2,
          followUpBudgetSeconds,
          triggerCondition: `Probe ${area.label.toLowerCase()} depth: missing assumptions, unexamined failure modes or unjustified choices.`,
          allowedProbeTypes: area.probeTypes,
        },
        evaluationRubricId: `RUBRIC_${qId}`,
        fallbackText: questionText,
        fallbackPurpose: `Assess ${area.label.toLowerCase()} for ${designProblem.title} (${difficulty} depth).`,
        fallbackExpectedEvidence: [...area.expectedEvidence, ...folded.flatMap((f) => f.expectedEvidence.slice(0, 1))],
        // Deterministic wording: never sent to the LLM for rewording.
        lockedWording: true,
        designArea: area.area,
        foldedDesignAreas: folded.map((f) => f.area),
        designProblemId: designProblem.problemId,
        templateVersion: SYSTEM_DESIGN_TEMPLATE_VERSION,
      });
    }
  }

  return { slots, warnings, designProblem, nextQuestionNumber: qCounter };
};

module.exports = {
  buildSystemDesignSlots,
  fitAreasToStage,
  getDesignArea,
};
