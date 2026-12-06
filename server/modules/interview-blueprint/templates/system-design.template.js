/**
 * Deterministic SYSTEM_DESIGN interview template.
 *
 * A system design interview is ONE design problem explored in phases, not a list of
 * unrelated technical questions. The template therefore defines:
 *   - a catalog of design problems (selected deterministically from role/JD context);
 *   - three dedicated stages (requirements -> architecture -> scaling/reliability);
 *   - nine design areas, each with its own question, expected evidence, misconceptions
 *     and rubric language;
 *   - four design competencies that group the areas for coverage and evaluation.
 *
 * No LLM is involved: wording is fixed so the phases stay coherent around one problem.
 */

const SYSTEM_DESIGN_TEMPLATE_VERSION = '1.0.0';

const SYSTEM_DESIGN_STAGE_TYPES = Object.freeze({
  REQUIREMENTS: 'SYSTEM_DESIGN_REQUIREMENTS',
  ARCHITECTURE: 'SYSTEM_DESIGN_ARCHITECTURE',
  SCALING: 'SYSTEM_DESIGN_SCALING',
});

const SYSTEM_DESIGN_STAGE_LABELS = Object.freeze({
  SYSTEM_DESIGN_REQUIREMENTS: {
    name: 'Requirements & Capacity Estimation',
    objective: 'Clarify functional and non-functional requirements and estimate scale before designing.',
  },
  SYSTEM_DESIGN_ARCHITECTURE: {
    name: 'High-Level Architecture, APIs & Data Model',
    objective: 'Design the core components, interfaces and storage for the system.',
  },
  SYSTEM_DESIGN_SCALING: {
    name: 'Scalability, Reliability & Trade-offs',
    objective: 'Evolve the design for growth and failure, and reason about bottlenecks and trade-offs.',
  },
});

const SYSTEM_DESIGN_STAGE_WEIGHTS = Object.freeze({
  INTRODUCTION: 0.06,
  PROJECT_DEEP_DIVE: 0.14,
  SYSTEM_DESIGN_REQUIREMENTS: 0.16,
  SYSTEM_DESIGN_ARCHITECTURE: 0.3,
  SYSTEM_DESIGN_SCALING: 0.24,
  CANDIDATE_QUESTIONS: 0.06,
  CLOSING: 0.04,
});

/** Design competencies. `stageTypes` drives stage.requiredCompetencies. */
const SYSTEM_DESIGN_COMPETENCIES = Object.freeze([
  {
    key: 'SD_REQUIREMENTS',
    name: 'System Design: Requirements & Estimation',
    stageTypes: [SYSTEM_DESIGN_STAGE_TYPES.REQUIREMENTS],
    requirementKeywords: ['requirement', 'estimation', 'capacity', 'product thinking', 'problem solving'],
  },
  {
    key: 'SD_INTERFACES',
    name: 'System Design: API & Data Modelling',
    stageTypes: [SYSTEM_DESIGN_STAGE_TYPES.ARCHITECTURE],
    requirementKeywords: [
      'api', 'rest', 'graphql', 'grpc', 'database', 'sql', 'nosql', 'mongo', 'postgres', 'mysql',
      'schema', 'data model', 'dynamo', 'cassandra', 'indexing',
    ],
  },
  {
    key: 'SD_ARCHITECTURE',
    name: 'System Design: Architecture & Scalability',
    stageTypes: [SYSTEM_DESIGN_STAGE_TYPES.ARCHITECTURE, SYSTEM_DESIGN_STAGE_TYPES.SCALING],
    requirementKeywords: [
      'system design', 'architecture', 'distributed', 'microservice', 'scalab', 'cache', 'caching',
      'redis', 'kafka', 'rabbitmq', 'queue', 'message broker', 'cloud', 'aws', 'gcp', 'azure',
      'kubernetes', 'docker', 'load balanc', 'cdn', 'sharding', 'performance',
    ],
  },
  {
    key: 'SD_RELIABILITY',
    name: 'System Design: Reliability & Trade-off Reasoning',
    stageTypes: [SYSTEM_DESIGN_STAGE_TYPES.SCALING],
    requirementKeywords: [
      'reliab', 'availability', 'fault', 'monitoring', 'observability', 'sre', 'devops', 'resilien',
      'disaster', 'incident', 'consistency', 'security',
    ],
  },
]);

/**
 * Design areas in interview order. `priority` decides which areas survive a tight
 * stage budget; an omitted area with `foldInto` is merged into its host question so
 * its evidence is still assessed.
 */
const SYSTEM_DESIGN_AREAS = Object.freeze([
  {
    area: 'REQUIREMENTS_GATHERING',
    label: 'Requirements gathering',
    stageType: SYSTEM_DESIGN_STAGE_TYPES.REQUIREMENTS,
    competencyKey: 'SD_REQUIREMENTS',
    priority: 'HIGH',
    question: (p) =>
      `Let's design ${p.title}: ${p.brief}. Before drawing anything, what clarifying questions would you ask, and which functional and non-functional requirements would you commit to for a first version?`,
    expectedEvidence: [
      'Separates functional from non-functional requirements (latency, availability, consistency, durability)',
      'Asks clarifying questions and states explicit scope boundaries and assumptions',
      'Identifies the core user flows the design must support',
    ],
    criticalMisconceptions: [
      'Jumping straight into components or technologies without clarifying requirements',
      'Ignoring non-functional requirements such as availability or latency targets',
    ],
    probeTypes: ['CLARIFICATION', 'DEEP_DIVE', 'EDGE_CASE'],
  },
  {
    area: 'CAPACITY_ESTIMATION',
    label: 'Capacity estimation',
    stageType: SYSTEM_DESIGN_STAGE_TYPES.REQUIREMENTS,
    competencyKey: 'SD_REQUIREMENTS',
    priority: 'MEDIUM',
    foldInto: 'REQUIREMENTS_GATHERING',
    foldText: 'Also give a rough back-of-the-envelope estimate of traffic and storage.',
    question: (p) =>
      `Assume ${p.scaleHint}. Walk me through a back-of-the-envelope estimate of requests per second, storage growth and bandwidth for ${p.title}. Which numbers most influence your design?`,
    expectedEvidence: [
      'Derives read/write QPS, storage and bandwidth from stated assumptions',
      'Distinguishes average from peak load and read/write ratio',
      'Connects the estimates to concrete design decisions',
    ],
    criticalMisconceptions: [
      'Estimates off by orders of magnitude or with no stated assumptions',
      'Producing numbers that never influence the design',
    ],
    probeTypes: ['CLARIFICATION', 'DEEP_DIVE', 'EDGE_CASE'],
  },
  {
    area: 'HIGH_LEVEL_ARCHITECTURE',
    label: 'High-level architecture',
    stageType: SYSTEM_DESIGN_STAGE_TYPES.ARCHITECTURE,
    competencyKey: 'SD_ARCHITECTURE',
    priority: 'HIGH',
    question: (p) =>
      `Sketch the high-level architecture for ${p.title}. What are the main components and services, and how does a request flow through them for the core use case?`,
    expectedEvidence: [
      'Names clear components (clients, load balancer, services, storage, async workers) with responsibilities',
      'Traces the end-to-end request/data flow for the core use case',
      'Separates synchronous and asynchronous paths where appropriate',
    ],
    criticalMisconceptions: [
      'Listing technologies without explaining component responsibilities or data flow',
      'A single monolithic box with no reasoning about boundaries',
    ],
    probeTypes: ['DEEP_DIVE', 'ALTERNATIVE_APPROACH', 'TRADE_OFF'],
  },
  {
    area: 'API_DESIGN',
    label: 'API design',
    stageType: SYSTEM_DESIGN_STAGE_TYPES.ARCHITECTURE,
    competencyKey: 'SD_INTERFACES',
    priority: 'HIGH',
    question: (p) =>
      `Define the key APIs for ${p.title}. What endpoints or operations would you expose, with what request and response shapes, and how would you handle pagination, idempotency and errors?`,
    expectedEvidence: [
      'Defines the core operations with sensible resources, parameters and responses',
      'Addresses idempotency, pagination, versioning or error semantics',
      'Considers authentication/authorisation and rate limiting at the API boundary',
    ],
    criticalMisconceptions: [
      'APIs that do not map to the stated requirements',
      'Ignoring retries/idempotency for operations that change state',
    ],
    probeTypes: ['CLARIFICATION', 'EDGE_CASE', 'ALTERNATIVE_APPROACH'],
  },
  {
    area: 'DATA_MODEL',
    label: 'Database design',
    stageType: SYSTEM_DESIGN_STAGE_TYPES.ARCHITECTURE,
    competencyKey: 'SD_INTERFACES',
    priority: 'HIGH',
    foldInto: 'API_DESIGN',
    foldText: 'Also outline the main entities and which kind of database you would store them in.',
    question: (p) =>
      `How would you model and store the data for ${p.title}? Which entities, keys and indexes would you use, and would you choose a relational or a NoSQL store — and why?`,
    expectedEvidence: [
      'Identifies core entities, relationships, keys and access patterns',
      'Justifies the storage choice (relational vs NoSQL) against access patterns and consistency needs',
      'Chooses indexes or partition keys that match the main queries',
    ],
    criticalMisconceptions: [
      'Choosing a database by popularity rather than access patterns',
      'Partition or index choices that create hot spots for the main query',
    ],
    probeTypes: ['DEEP_DIVE', 'TRADE_OFF', 'ALTERNATIVE_APPROACH'],
  },
  {
    area: 'SCALABILITY',
    label: 'Scalability',
    stageType: SYSTEM_DESIGN_STAGE_TYPES.SCALING,
    competencyKey: 'SD_ARCHITECTURE',
    priority: 'HIGH',
    question: (p) =>
      `Traffic for ${p.title} grows 10x. How does your design scale? Talk about horizontal scaling, caching, partitioning or sharding, and asynchronous processing.`,
    expectedEvidence: [
      'Scales stateless tiers horizontally and explains how state is handled',
      'Uses caching, replication, partitioning or queues with clear rationale',
      'Explains cache invalidation or data distribution consequences',
    ],
    criticalMisconceptions: [
      'Answering "add more servers" without addressing the stateful/data tier',
      'Adding a cache without considering invalidation or consistency',
    ],
    probeTypes: ['DEEP_DIVE', 'TRADE_OFF', 'EDGE_CASE'],
  },
  {
    area: 'RELIABILITY',
    label: 'Reliability',
    stageType: SYSTEM_DESIGN_STAGE_TYPES.SCALING,
    competencyKey: 'SD_RELIABILITY',
    priority: 'HIGH',
    question: (p) =>
      `What can fail in ${p.title}, and how does your design stay available and correct when a service, a database node or a whole zone goes down?`,
    expectedEvidence: [
      'Identifies concrete failure modes and single points of failure',
      'Applies redundancy, replication, retries with backoff, timeouts or circuit breakers',
      'Discusses data durability, recovery and monitoring/alerting',
    ],
    criticalMisconceptions: [
      'Assuming components never fail or retrying without idempotency',
      'Ignoring single points of failure in the data tier',
    ],
    probeTypes: ['EDGE_CASE', 'DEEP_DIVE', 'ALTERNATIVE_APPROACH'],
  },
  {
    area: 'BOTTLENECK_ANALYSIS',
    label: 'Bottleneck analysis',
    stageType: SYSTEM_DESIGN_STAGE_TYPES.SCALING,
    competencyKey: 'SD_ARCHITECTURE',
    priority: 'MEDIUM',
    foldInto: 'SCALABILITY',
    foldText: 'Which component becomes the bottleneck first?',
    question: (p) =>
      `Where is the first bottleneck in your design for ${p.title}, how would you detect it in production, and what would you change to remove it?`,
    expectedEvidence: [
      'Pinpoints the most likely bottleneck (hot partition, database writes, fan-out, network)',
      'Explains how it would be detected through metrics, load testing or profiling',
      'Proposes a targeted mitigation and its cost',
    ],
    criticalMisconceptions: [
      'Naming a bottleneck without evidence or a way to measure it',
      'Mitigations that move the bottleneck without acknowledging it',
    ],
    probeTypes: ['DEEP_DIVE', 'EDGE_CASE', 'TRADE_OFF'],
  },
  {
    area: 'TRADE_OFFS',
    label: 'Trade-offs',
    stageType: SYSTEM_DESIGN_STAGE_TYPES.SCALING,
    competencyKey: 'SD_RELIABILITY',
    priority: 'MEDIUM',
    foldInto: 'RELIABILITY',
    foldText: 'What consistency or availability trade-off are you making?',
    question: (p) =>
      `Looking back at your design for ${p.title}, what are the two most important trade-offs you made — for example consistency versus availability, or latency versus cost — and when would you choose differently?`,
    expectedEvidence: [
      'Articulates explicit trade-offs (CAP/consistency, latency vs cost, simplicity vs flexibility)',
      'Ties each trade-off back to the requirements',
      'States conditions under which a different choice would be better',
    ],
    criticalMisconceptions: [
      'Presenting the design as having no downsides',
      'Trade-offs disconnected from the requirements gathered earlier',
    ],
    probeTypes: ['TRADE_OFF', 'ALTERNATIVE_APPROACH', 'CLARIFICATION'],
  },
]);

/** Design problem catalog. Selection is deterministic from role/JD text. */
const SYSTEM_DESIGN_PROBLEMS = Object.freeze([
  {
    problemId: 'PAYMENTS',
    title: 'a payment processing service',
    brief: 'merchants accept card payments at checkout, issue refunds and reconcile settlements',
    scaleHint: '5 million payments per day with sharp peaks during sales events',
    keywords: ['payment', 'stripe', 'fintech', 'billing', 'checkout', 'wallet', 'bank'],
  },
  {
    problemId: 'CHAT',
    title: 'a real-time chat service',
    brief: 'users exchange one-to-one and group messages with delivery receipts and online presence',
    scaleHint: '10 million daily active users sending 40 messages each per day',
    keywords: ['chat', 'messaging', 'websocket', 'real-time', 'realtime', 'socket'],
  },
  {
    problemId: 'ECOMMERCE_ORDERS',
    title: 'an e-commerce order management service',
    brief: 'customers browse a catalog, place orders and track them while inventory stays consistent',
    scaleHint: '2 million orders per day and 50 million product page views',
    keywords: ['ecommerce', 'e-commerce', 'order', 'inventory', 'cart', 'retail', 'marketplace'],
  },
  {
    problemId: 'NOTIFICATIONS',
    title: 'a notification delivery service',
    brief: 'other services send email, SMS and push notifications with user preferences and retries',
    scaleHint: '100 million notifications per day across all channels',
    keywords: ['notification', 'email', 'sms', 'push'],
  },
  {
    problemId: 'FILE_STORAGE',
    title: 'a file upload and sharing service',
    brief: 'users upload files, share them by link and download them from anywhere',
    scaleHint: '20 million uploads per day with an average size of 2 MB',
    keywords: ['file', 'storage', 'upload', 's3', 'media', 'video', 'image', 'cdn'],
  },
  {
    problemId: 'EVENT_ANALYTICS',
    title: 'an event analytics ingestion pipeline',
    brief: 'applications send user events that power near-real-time dashboards and daily reports',
    scaleHint: '50,000 events per second at peak',
    keywords: ['analytics', 'data pipeline', 'kafka', 'etl', 'event', 'streaming', 'data engineer', 'warehouse'],
  },
  {
    problemId: 'NEWS_FEED',
    title: 'a social news feed',
    brief: 'users follow others and see a ranked feed of recent posts',
    scaleHint: '50 million daily active users each refreshing the feed 10 times a day',
    keywords: ['feed', 'social', 'timeline', 'follower', 'content'],
  },
  {
    problemId: 'URL_SHORTENER',
    title: 'a URL shortening service',
    brief: 'users create short links that redirect to long URLs, with click analytics',
    scaleHint: '100 million new links per month and 10 billion redirects per month',
    keywords: ['url', 'link', 'web'],
  },
]);

const DEFAULT_PROBLEM_ID = 'URL_SHORTENER';

/**
 * Pick the design problem whose keywords best match the role and requirement names.
 * Ties resolve to catalog order; no match falls back to the URL shortener.
 */
const selectDesignProblem = ({ targetRole = '', requirementNames = [] } = {}) => {
  const haystack = `${targetRole} ${requirementNames.join(' ')}`.toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const problem of SYSTEM_DESIGN_PROBLEMS) {
    const score = problem.keywords.reduce((sum, kw) => sum + (haystack.includes(kw) ? 1 : 0), 0);
    if (score > bestScore) {
      best = problem;
      bestScore = score;
    }
  }
  return best || SYSTEM_DESIGN_PROBLEMS.find((p) => p.problemId === DEFAULT_PROBLEM_ID);
};

const getDesignArea = (area) => SYSTEM_DESIGN_AREAS.find((a) => a.area === area) || null;

const isSystemDesignStageType = (stageType) =>
  Object.values(SYSTEM_DESIGN_STAGE_TYPES).includes(String(stageType || ''));

module.exports = {
  SYSTEM_DESIGN_TEMPLATE_VERSION,
  SYSTEM_DESIGN_STAGE_TYPES,
  SYSTEM_DESIGN_STAGE_LABELS,
  SYSTEM_DESIGN_STAGE_WEIGHTS,
  SYSTEM_DESIGN_COMPETENCIES,
  SYSTEM_DESIGN_AREAS,
  SYSTEM_DESIGN_PROBLEMS,
  selectDesignProblem,
  getDesignArea,
  isSystemDesignStageType,
};
