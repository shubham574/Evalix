const mongoose = require('mongoose');

const AssessmentSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
    },
    mcqSetId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'MCQ',
      required: true,
    },
    jobRole: {
      type: String,
      required: true,
    },
    score: {
      type: Number,
      required: true,
    },
    totalQuestions: {
      type: Number,
      required: true,
    },
    correctAnswers: {
      type: Number,
      required: true,
    },
    incorrectAnswers: {
      type: Number,
      required: true,
    },
    accuracy: {
      type: Number,
      required: true,
    },
    timeTaken: {
      type: Number, // In seconds
      required: true,
    },
    answers: [
      {
        questionIndex: Number,
        selectedAnswer: Number,
        isCorrect: Boolean,
      },
    ],
  },
  {
    timestamps: true,
  }
);

// History lists and per-user lookups filter by userId and sort by newest (audit D-2).
AssessmentSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model('Assessment', AssessmentSchema);
