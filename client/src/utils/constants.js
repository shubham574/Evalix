export const EXPERIENCE_LEVELS = [
  'Fresher',
  '1-3 Years',
  '3-5 Years',
  '5-8 Years',
  '8+ Years',
];

export const DIFFICULTY_LEVELS = [
  { value: 'easy', label: 'Easy' },
  { value: 'medium', label: 'Medium' },
  { value: 'hard', label: 'Hard' },
  { value: 'mixed', label: 'Mixed' },
];

export const MCQ_COUNTS = [10, 20, 50, 100];

export const QUESTION_CATEGORIES = [
  { value: 'technical', label: 'Technical' },
  { value: 'scenario', label: 'Scenario-Based' },
  { value: 'coding', label: 'Coding / Problem Solving' },
  { value: 'system-design', label: 'System Design' },
  { value: 'hr', label: 'HR / Behavioral' },
];

export const MOCK_QUESTION_COUNTS = [5, 10, 20];

// Canonical interview types — must match server/modules/common/domain/interview-types.js
export const INTERVIEW_TYPES = [
  { value: 'MIXED', label: 'Mixed', sub: 'Role-aware blend' },
  { value: 'TECHNICAL', label: 'Technical', sub: 'Concepts & practical' },
  { value: 'BEHAVIORAL', label: 'Behavioral', sub: 'STAR & ownership' },
  { value: 'SYSTEM_DESIGN', label: 'System Design', sub: 'Architecture & scale' },
  { value: 'ROLE_SPECIFIC', label: 'Role-Specific', sub: 'Domain competencies' },
];
export const DEFAULT_INTERVIEW_TYPE = 'MIXED';
