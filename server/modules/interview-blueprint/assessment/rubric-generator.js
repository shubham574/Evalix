const { EvaluationRubricSchema } = require('./rubric.schema');
const { getDesignArea } = require('../templates/system-design.template');

const RUBRIC_VERSION = '1.1';

/**
 * System design rubric: descriptors are written about design reasoning for the specific
 * area (requirements, estimation, APIs, data, scaling ...), not generic concept recall.
 */
const buildSystemDesignDescriptors = (areaLabel) => {
  const area = areaLabel.toLowerCase();
  return [
    {
      rating: 1,
      label: 'Insufficient Evidence',
      descriptor: `No workable approach to ${area}; jumps to tools or components without reasoning about the problem.`,
    },
    {
      rating: 2,
      label: 'Limited Design Reasoning',
      descriptor: `Partial ${area} with unstated assumptions or choices that do not follow from the requirements.`,
    },
    {
      rating: 3,
      label: 'Meets Expected Standard',
      descriptor: `Sound ${area} with explicit assumptions and choices justified against the requirements.`,
    },
    {
      rating: 4,
      label: 'Strong Design Reasoning',
      descriptor: `Thorough ${area} that weighs alternatives, names trade-offs and anticipates failure or growth.`,
    },
    {
      rating: 5,
      label: 'Excellent Design Judgment',
      descriptor: `Expert ${area}: quantified reasoning, clear trade-offs, failure modes and an evolution path tied to requirements.`,
    },
  ];
};

const buildSystemDesignRubric = (q, compName) => {
  const areas = [q.designArea, ...(q.foldedDesignAreas || [])].map(getDesignArea).filter(Boolean);
  const primary = areas[0];
  return {
    rubricId: q.evaluationRubricId,
    competencyId: q.competencyIds[0],
    questionId: q.questionId,
    ratingScale: '1-5',
    ratingDescriptors: buildSystemDesignDescriptors(primary.label),
    expectedEvidence: q.expectedEvidence,
    criticalMisconceptions: areas.flatMap((a) => a.criticalMisconceptions),
    evaluationNotes: `System design (${areas.map((a) => a.label).join(', ')}) for ${compName}: evaluate the reasoning process — clarified assumptions, justified choices and trade-offs — not recall of specific technologies. There is no single correct architecture.`,
    partialCreditGuidance: `Award partial credit (rating 2-3) for a coherent approach with sound intuition even if some ${primary.label.toLowerCase()} details are missing or simplified.`,
    rubricVersion: RUBRIC_VERSION,
  };
};

const buildFivePointDescriptors = (competencyName, expectedEvidence = []) => {
  const focus = expectedEvidence[0] || `core ${competencyName} principles`;
  return [
    {
      rating: 1,
      label: 'Insufficient Evidence',
      descriptor: `Unable to explain ${competencyName} concepts or provides fundamentally incorrect reasoning regarding ${focus}.`,
    },
    {
      rating: 2,
      label: 'Limited Understanding',
      descriptor: `Shows surface-level familiarity with ${competencyName} but misses key mechanisms or ${focus}.`,
    },
    {
      rating: 3,
      label: 'Meets Expected Standard',
      descriptor: `Accurately explains ${competencyName} and demonstrates ${focus} with coherent practical reasoning.`,
    },
    {
      rating: 4,
      label: 'Strong Understanding',
      descriptor: `Demonstrates solid command of ${competencyName}, ${focus}, edge cases, and real-world trade-offs.`,
    },
    {
      rating: 5,
      label: 'Excellent Depth & Application',
      descriptor: `Articulates deep mastery of ${competencyName}, ${focus}, failure modes, and architectural/business impact.`,
    },
  ];
};

const generateRubricsForQuestions = ({ questions = [], competencies = [] }) => {
  const compById = new Map(competencies.map((c) => [c.competencyId, c]));

  return questions.map((q) => {
    const comp = compById.get(q.competencyIds[0]);
    const compName = comp?.name || q.competencyIds[0];

    if (q.questionType === 'SYSTEM_DESIGN' && getDesignArea(q.designArea)) {
      return EvaluationRubricSchema.parse(buildSystemDesignRubric(q, compName));
    }

    const rubric = {
      rubricId: q.evaluationRubricId,
      competencyId: q.competencyIds[0],
      questionId: q.questionId,
      ratingScale: '1-5',
      ratingDescriptors: buildFivePointDescriptors(compName, q.expectedEvidence),
      expectedEvidence: q.expectedEvidence,
      criticalMisconceptions: [
        `Confusing ${compName} fundamentals or overlooking failure/edge-case behaviour.`,
      ],
      evaluationNotes: `Assess underlying conceptual accuracy and practical judgment on ${compName}; do not penalize non-verbatim terminology.`,
      partialCreditGuidance: `Award partial credit (rating 2-3) if candidate identifies correct intuition around ${compName} without full terminology.`,
      rubricVersion: RUBRIC_VERSION,
    };

    return EvaluationRubricSchema.parse(rubric);
  });
};

module.exports = {
  RUBRIC_VERSION,
  generateRubricsForQuestions,
};
