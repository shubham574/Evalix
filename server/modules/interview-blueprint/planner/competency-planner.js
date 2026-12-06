const crypto = require('crypto');

const { INTERVIEW_TYPES, DEFAULT_INTERVIEW_TYPE } = require('../../common/domain/interview-types');
const { SYSTEM_DESIGN_COMPETENCIES } = require('../templates/system-design.template');

const COMPETENCY_PLANNER_VERSION = '1.1.0';

const makeCompetencyId = (name) => {
  const slug = String(name || 'COMP')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 18);
  const hash = crypto.createHash('sha1').update(String(name || '')).digest('hex').slice(0, 6);
  return `COMP_${slug || 'GEN'}_${hash}`;
};

const MAX_COMPETENCIES_BY_MINUTES = (minutes) => {
  if (minutes <= 15) return 3;
  if (minutes <= 30) return 5;
  if (minutes <= 45) return 7;
  if (minutes <= 60) return 9;
  return 12;
};

/**
 * Build a deterministic competency coverage plan from Module 3 assessments & JD requirements.
 * - Distinguishes MUST_HAVE vs PREFERRED vs OPTIONAL
 * - Deduplicates overlapping requirements by normalizedName
 * - Tracks any requirements excluded due to duration budget
 */
/**
 * SYSTEM_DESIGN: the assessed competencies are the template's design competencies.
 * JD requirements are attached to the design competency they relate to (keyword match);
 * requirements a design interview cannot assess are reported as excluded, never silently dropped.
 */
const buildSystemDesignCompetencyPlan = ({ requirements = [], assessments = [], seniorityLevel = 'MID' }) => {
  const assessmentByReqId = new Map(assessments.map((a) => [a.requirementId, a]));
  const isSenior = ['SENIOR', 'LEAD', 'PRINCIPAL'].some((s) =>
    String(seniorityLevel || '').toUpperCase().includes(s)
  );

  const attached = new Map(SYSTEM_DESIGN_COMPETENCIES.map((c) => [c.key, []]));
  const excludedRequirements = [];

  for (const req of requirements) {
    const text = String(req.normalizedName || req.originalWording || '').toLowerCase();
    if (!text) continue;
    const match =
      req.category === 'BEHAVIOURAL'
        ? null
        : SYSTEM_DESIGN_COMPETENCIES.find((c) => c.requirementKeywords.some((kw) => text.includes(kw)));
    if (match) {
      attached.get(match.key).push(req);
    } else {
      excludedRequirements.push({
        name: req.normalizedName || req.originalWording,
        requirementType: req.requirementType || 'MUST_HAVE',
        sourceRequirementIds: [req.requirementId],
        reason:
          req.category === 'BEHAVIOURAL'
            ? 'Behavioural requirement is not assessed in a SYSTEM_DESIGN interview (practise it with BEHAVIORAL or MIXED).'
            : 'Requirement is outside the system design scope (practise it with TECHNICAL or MIXED).',
      });
    }
  }

  const competencies = SYSTEM_DESIGN_COMPETENCIES.map((c) => {
    const reqs = attached.get(c.key);
    const hasGap = reqs.some((r) => {
      const ass = assessmentByReqId.get(r.requirementId);
      return ass && (ass.assessment === 'NOT_EVIDENCED' || ass.verificationNeeded);
    });
    return {
      competencyId: makeCompetencyId(c.name),
      name: c.name,
      category: 'SYSTEM_DESIGN',
      requirementType: 'MUST_HAVE',
      priority: 'HIGH',
      assessmentDepth: isSenior || hasGap ? 'DEEP' : 'STANDARD',
      sourceRequirementIds: reqs.map((r) => r.requirementId),
      assessmentMethods: ['SYSTEM_DESIGN'],
      hasEvidenceGap: hasGap,
      designCompetencyKey: c.key,
      designStageTypes: [...c.stageTypes],
    };
  });

  return { competencies, excludedRequirements, plannerVersion: COMPETENCY_PLANNER_VERSION };
};

const buildCompetencyPlan = ({
  requirements = [],
  assessments = [],
  durationMinutes = 45,
  interviewType = DEFAULT_INTERVIEW_TYPE,
  seniorityLevel = 'MID',
}) => {
  if (interviewType === INTERVIEW_TYPES.SYSTEM_DESIGN) {
    return buildSystemDesignCompetencyPlan({ requirements, assessments, seniorityLevel });
  }

  const assessmentByReqId = new Map(assessments.map((a) => [a.requirementId, a]));

  // Deduplicate overlapping requirements by lowercase normalized name
  const grouped = new Map();
  for (const req of requirements) {
    // interviewType is canonical; req.category is the Module 3 requirement category (British spelling).
    if (interviewType === INTERVIEW_TYPES.BEHAVIORAL && req.category === 'TECHNICAL') continue;
    if (interviewType === INTERVIEW_TYPES.TECHNICAL && req.category === 'BEHAVIOURAL') continue;

    const key = String(req.normalizedName || req.originalWording || '').toLowerCase().trim();
    if (!key) continue;

    const ass = assessmentByReqId.get(req.requirementId);
    if (!grouped.has(key)) {
      grouped.set(key, {
        name: req.normalizedName || req.originalWording,
        category: req.category,
        requirementType: req.requirementType || 'MUST_HAVE',
        sourceRequirementIds: [],
        assessmentStatuses: [],
        verificationNeeded: false,
      });
    }
    const g = grouped.get(key);
    g.sourceRequirementIds.push(req.requirementId);
    if (req.requirementType === 'MUST_HAVE') g.requirementType = 'MUST_HAVE';
    if (ass) {
      g.assessmentStatuses.push(ass.assessment);
      if (ass.verificationNeeded) g.verificationNeeded = true;
    }
  }

  // Score priority deterministically: MUST_HAVE > PREFERRED > OPTIONAL; evidence gaps get deeper probing
  const rankOrder = { MUST_HAVE: 3, PREFERRED: 2, OPTIONAL: 1 };
  const candidates = Array.from(grouped.values()).sort((a, b) => {
    const rDiff = (rankOrder[b.requirementType] || 0) - (rankOrder[a.requirementType] || 0);
    if (rDiff !== 0) return rDiff;
    const aGap = a.assessmentStatuses.includes('NOT_EVIDENCED') || a.verificationNeeded ? 1 : 0;
    const bGap = b.assessmentStatuses.includes('NOT_EVIDENCED') || b.verificationNeeded ? 1 : 0;
    return bGap - aGap;
  });

  const maxCount = MAX_COMPETENCIES_BY_MINUTES(durationMinutes);
  const included = candidates.slice(0, maxCount);
  const excluded = candidates.slice(maxCount);

  const isSenior = ['SENIOR', 'LEAD', 'PRINCIPAL'].some((s) =>
    String(seniorityLevel || '').toUpperCase().includes(s)
  );

  const competencies = included.map((c) => {
    const priority =
      c.requirementType === 'MUST_HAVE'
        ? 'HIGH'
        : c.requirementType === 'PREFERRED'
        ? 'MEDIUM'
        : 'LOW';

    const hasGap =
      c.assessmentStatuses.includes('NOT_EVIDENCED') ||
      c.assessmentStatuses.includes('REQUIRES_CANDIDATE_CONFIRMATION') ||
      c.verificationNeeded;

    const assessmentDepth =
      priority === 'HIGH' && (isSenior || hasGap)
        ? 'DEEP'
        : priority === 'HIGH' || hasGap
        ? 'STANDARD'
        : 'LIGHT';

    const assessmentMethods =
      c.category === 'BEHAVIOURAL'
        ? ['BEHAVIOURAL']
        : c.category === 'TECHNICAL'
        ? assessmentDepth === 'DEEP'
          ? ['CONCEPTUAL', 'PRACTICAL']
          : ['CONCEPTUAL', 'SCENARIO']
        : ['SCENARIO'];

    return {
      competencyId: makeCompetencyId(c.name),
      name: c.name,
      category: c.category,
      requirementType: c.requirementType,
      priority,
      assessmentDepth,
      sourceRequirementIds: c.sourceRequirementIds,
      assessmentMethods,
      hasEvidenceGap: hasGap,
    };
  });

  const excludedRequirements = excluded.map((c) => ({
    name: c.name,
    requirementType: c.requirementType,
    sourceRequirementIds: c.sourceRequirementIds,
    reason: `Excluded due to ${durationMinutes}-minute interview duration cap (${maxCount} competencies max).`,
  }));

  return {
    competencies,
    excludedRequirements,
    plannerVersion: COMPETENCY_PLANNER_VERSION,
  };
};

module.exports = {
  COMPETENCY_PLANNER_VERSION,
  buildCompetencyPlan,
  makeCompetencyId,
};
