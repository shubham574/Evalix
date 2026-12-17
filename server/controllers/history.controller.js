const Assessment = require('../models/Assessment');
const MockInterview = require('../models/MockInterview');
const LiveInterview = require('../models/LiveInterview');
const JobAnalysis = require('../models/JobAnalysis');
const MCQ = require('../models/MCQ');
const InterviewQuestion = require('../models/InterviewQuestion');
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');

// @desc    Get combined history
// @route   GET /api/history
// @access  Private
const HISTORY_SOURCES = [
  ['analysis', JobAnalysis, ''],
  ['mcq', MCQ, '-questions'],
  ['assessment', Assessment, ''],
  ['interview', InterviewQuestion, '-questions'],
  ['mock', MockInterview, '-questions -responses'],
  ['live', LiveInterview, '-questions -responses'],
];
const MAX_LIMIT = 100;
const MAX_PAGE = 200;

/**
 * Server-side pagination over six collections (audit D-2). The newest (skip + limit) items of
 * the union are always among the newest (skip + limit) items of each collection, so each
 * source is queried sorted and bounded (indexed on { userId, createdAt }) in parallel, and only
 * those rows are merged. Previously every row of every collection was loaded and paginated in
 * memory.
 */
exports.getHistory = asyncHandler(async (req, res, next) => {
  const userId = req.auth.userId;
  const type = String(req.query.type || 'all');
  const page = Math.min(MAX_PAGE, Math.max(1, Number.parseInt(req.query.page, 10) || 1));
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
  const skip = (page - 1) * limit;

  const sources = HISTORY_SOURCES.filter(([name]) => type === 'all' || type === name);
  if (sources.length === 0) {
    return next(new ApiError(400, 'Invalid history type'));
  }

  const perSource = await Promise.all(
    sources.map(async ([name, Model, projection]) => {
      const [items, total] = await Promise.all([
        Model.find({ userId }).select(projection).sort({ createdAt: -1 }).limit(skip + limit).lean(),
        Model.countDocuments({ userId }),
      ]);
      return { total, items: items.map((item) => ({ ...item, historyType: name })) };
    })
  );

  const total = perSource.reduce((n, s) => n + s.total, 0);
  const merged = perSource
    .flatMap((s) => s.items)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const paginatedResults = merged.slice(skip, skip + limit);

  res.status(200).json({
    success: true,
    count: total,
    pagination: {
      total,
      page,
      pages: Math.ceil(total / limit),
    },
    data: paginatedResults,
  });
});

// @desc    Delete history item
// @route   DELETE /api/history/:type/:id
// @access  Private
exports.deleteHistoryItem = asyncHandler(async (req, res, next) => {
  const { type, id } = req.params;
  const userId = req.auth.userId;

  let model;
  switch (type) {
    case 'analysis': model = JobAnalysis; break;
    case 'mcq': model = MCQ; break;
    case 'assessment': model = Assessment; break;
    case 'interview': model = InterviewQuestion; break;
    case 'mock': model = MockInterview; break;
    case 'live': model = LiveInterview; break;
    default: return next(new ApiError(400, 'Invalid history type'));
  }

  const item = await model.findOneAndDelete({ _id: id, userId });

  if (!item) {
    return next(new ApiError(404, 'Item not found or unauthorized'));
  }

  res.status(200).json({ success: true, data: {} });
});
