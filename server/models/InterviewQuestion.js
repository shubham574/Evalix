const mongoose = require('mongoose');

const InterviewQuestionSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
    },
    jobRole: {
      type: String,
      required: true,
    },
    category: {
      type: String,
      enum: ['technical', 'scenario', 'coding', 'system-design', 'hr'],
      required: true,
    },
    questions: [
      {
        question: String,
        idealAnswer: String,
        keyPoints: [String],
        commonMistakes: [String],
      },
    ],
  },
  {
    timestamps: true,
  }
);

// History lists and per-user lookups filter by userId and sort by newest (audit D-2).
InterviewQuestionSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model('InterviewQuestion', InterviewQuestionSchema);
