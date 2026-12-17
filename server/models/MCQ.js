const mongoose = require('mongoose');

const MCQSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
    },
    jobRole: {
      type: String,
      required: true,
    },
    difficulty: {
      type: String,
      enum: ['easy', 'medium', 'hard', 'mixed'],
      required: true,
    },
    count: {
      type: Number,
      required: true,
    },
    questions: [
      {
        question: String,
        options: [String],
        correctAnswer: Number, // Index of correct option (0-3)
        explanation: String,
        topic: String,
        difficulty: String,
      },
    ],
  },
  {
    timestamps: true,
  }
);

// History lists and per-user lookups filter by userId and sort by newest (audit D-2).
MCQSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model('MCQ', MCQSchema);
