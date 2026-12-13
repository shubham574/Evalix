/**
 * One rendering of long-term candidate memory for BOTH interviewers (structured text planner
 * and Gemini Live), so the two voice paths never see different candidate knowledge.
 */
const CANDIDATE_HISTORY_RULES = [
  'CANDIDATE HISTORY (from the candidate\'s EARLIER practice interviews on Evalix, each item backed by their own words):',
  '- Use it to personalise: connect a new question to an experience they described before ("Last time you described debugging a slow endpoint by checking logs first; ...").',
  '- It is background, not a verdict: never assume current ability from it, never tell the candidate what they "know" or "failed", never mention scores.',
  '- Status meanings: DEMONSTRATED / PARTIALLY_DEMONSTRATED = shown in an earlier interview; EXPERIENCE_DESCRIBED / CANDIDATE_CONFIRMED = they said so; RESUME_CLAIMED = only on the resume (verify, do not assume).',
  '- openClarifications are facts where their earlier statements disagreed: if one is relevant to the current question, you may ask ONE short, neutral clarifying question about it.',
  '- Do not bring up personal details; stay on professional experience and skills.',
];

/** Compact JSON view of a stored longTermContext (already bounded at retrieval time). */
const formatCandidateHistory = (longTermContext) => {
  if (!longTermContext || typeof longTermContext !== 'object') return null;
  const { previousInterviews = 0, knowledge = [], openClarifications = [], episodes = [], procedures = [] } = longTermContext;
  if (!knowledge.length && !episodes.length && !procedures.length && !openClarifications.length) return null;
  return {
    previousInterviews,
    knowledge,
    openClarifications,
    experiences: episodes,
    howTheyWork: procedures,
  };
};

module.exports = { CANDIDATE_HISTORY_RULES, formatCandidateHistory };
