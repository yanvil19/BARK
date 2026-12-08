const { decryptExamQuestions, decryptQuestion } = require('../services/encryptionService');
const MockBoardExam = require('../models/MockBoardExam');
const StudentExamAttempt = require('../models/StudentExamAttempt');
const mongoose = require('mongoose');
const {
  calculateScore,
  attemptPercentage,
  attemptScoreOutOf,
  takerRules,
  applyRunProgress,
  resumeRunState,
} = require('../utils/examAttemptUtils');

// Helper to shuffle arrays
function shuffleArray(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

// [GROUPED QUESTIONS] Group-aware shuffle:
// Questions sharing a groupId are treated as a single slot and kept in their
// internal groupOrder. Solo questions (groupId === null) are individual slots.
function shuffleQuestionsGroupAware(questions) {
  const slots = [];
  const groupMap = new Map(); // groupId -> Question[]

  for (const q of questions) {
    const gid = q.groupId ? String(q.groupId).trim() : null;
    if (!gid) {
      slots.push([q]); // solo question as its own slot
    } else {
      if (!groupMap.has(gid)) {
        groupMap.set(gid, []);
      }
      groupMap.get(gid).push(q);
    }
  }

  // Sort each group internally by groupOrder
  for (const [, members] of groupMap) {
    members.sort((a, b) => (Number(a.groupOrder) || 0) - (Number(b.groupOrder) || 0));
    slots.push(members);
  }

  // Shuffle at the slot level
  shuffleArray(slots);

  // Flatten slots back to a single question list
  return slots.flat();
}

const PROGRESS_LOG_THRESHOLDS = [25, 50, 75];

function isStudentExamTaker(user) {
  return user.role === 'student' && user.userType !== 'alumni' && Boolean(user.program);
}

function canTakeStudentExam(user, exam) {
  return isStudentExamTaker(user)
    && String(exam.program) === String(user.program)
    && (exam.targetAudience || 'student') === 'student';
}

async function advanceExamStatuses(query = {}) {
  const now = new Date();

  await MockBoardExam.updateMany(
    {
      ...query,
      status: 'published',
      startDateTime: { $lte: now },
      endDateTime: { $gt: now },
    },
    { $set: { status: 'ongoing' } }
  );

  await MockBoardExam.updateMany(
    {
      ...query,
      status: { $in: ['published', 'ongoing'] },
      endDateTime: { $lt: now },
    },
    { $set: { status: 'finished' } }
  );
}

function countAnsweredQuestions(attempt) {
  if (!attempt.answers) return 0;
  if (attempt.answers instanceof Map) {
    return [...attempt.answers.values()].filter(Boolean).length;
  }
  return Object.values(attempt.answers).filter(Boolean).length;
}

function recordProgressMilestones(attempt) {
  const totalQuestions = attempt.randomizedQuestions?.length || 0;
  if (totalQuestions <= 0) return;

  const percent = Math.min(
    100,
    Math.floor((countAnsweredQuestions(attempt) / totalQuestions) * 100),
  );

  if (!attempt.progressMilestones) {
    attempt.progressMilestones = [];
  }

  const loggedPercents = new Set(attempt.progressMilestones.map((m) => m.percent));

  for (const threshold of PROGRESS_LOG_THRESHOLDS) {
    if (percent >= threshold && !loggedPercents.has(threshold)) {
      attempt.progressMilestones.push({
        percent: threshold,
        loggedAt: new Date(),
      });
      loggedPercents.add(threshold);
    }
  }
}

async function autoSubmitIfExpired(attempt) {
  const exam = await MockBoardExam.findById(attempt.exam);
  const now = new Date();

  if (now >= exam.endDateTime && attempt.status === 'in_progress') {
    attempt.status = 'submitted';
    attempt.endTime = exam.endDateTime;
    attempt.autoSubmitted = true;
    recordProgressMilestones(attempt);
    await calculateScore(attempt, exam);
    await attempt.save();
    return true;
  }
  return false;
}

async function getAvailableExams(req, res) {
  try {
    if (!isStudentExamTaker(req.user)) return res.json({ exams: [] });

    const now = new Date();
    await advanceExamStatuses({ program: req.user.program });

    const exams = await MockBoardExam.find({
      program: req.user.program,
      status: { $in: ['published', 'ongoing'] },
      endDateTime: { $gt: now },
      targetAudience: { $in: ['student', null] },
    })
      .select('name startDateTime endDateTime status program subjectTags questions publishedBy publishedAt createdBy createdAt')
      .populate('program', 'name code')
      .populate('subjectTags', 'name')
      .populate('publishedBy', 'name')
      .populate('createdBy', 'name')
      .sort({ startDateTime: 1 })
      .lean();

    const enriched = exams.map((exam) => {
      const questionCount = exam.questions?.length ?? 0;
      // Exams published before publish tracking fall back to their creator and creation time
      const publishedByName = (exam.publishedBy || exam.createdBy)?.name || null;
      const publishedAt = exam.publishedAt || exam.createdAt || null;
      delete exam.questions;
      delete exam.publishedBy;
      delete exam.createdBy;
      delete exam.createdAt;

      const durationMinutes =
        exam.startDateTime && exam.endDateTime
          ? Math.round((new Date(exam.endDateTime) - new Date(exam.startDateTime)) / 60000)
          : null;

      let examCardStatus;
      if (!exam.startDateTime || !exam.endDateTime) {
        examCardStatus = 'upcoming';
      } else if (now < new Date(exam.startDateTime)) {
        examCardStatus = 'upcoming';
      } else if ((new Date(exam.endDateTime) - now) / (1000 * 60 * 60) <= 24) {
        examCardStatus = 'closing_soon';
      } else {
        examCardStatus = 'open';
      }

      return { ...exam, durationMinutes, questionCount, examCardStatus, publishedAt, publishedByName };
    });

    res.json({ exams: enriched.map(decryptExamQuestions) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Something went wrong. Please try again later.' });
  }
}

async function startExam(req, res) {
  try {
    const examId = req.params.id;
    const exam = await MockBoardExam.findById(examId).select('program targetAudience');

    if (!exam) return res.status(404).json({ message: 'Exam not found' });
    if (!canTakeStudentExam(req.user, exam)) {
      return res.status(403).json({ message: 'You are not eligible for this exam.' });
    }

    const now = new Date();

    await advanceExamStatuses({
      _id: exam._id,
      program: req.user.program,
      targetAudience: { $in: ['student', null] },
    });
    const currentExam = await MockBoardExam.findById(examId).populate({
      path: 'questions',
      select: 'description images answers tag groupId groupOrder groupContext groupContextImages',
    });
    if (!currentExam) return res.status(404).json({ message: 'Exam not found' });
    if (!canTakeStudentExam(req.user, currentExam)) {
      return res.status(403).json({ message: 'You are not eligible for this exam.' });
    }

    if (now < currentExam.startDateTime) {
      return res.status(403).json({
        message: 'This exam has not started yet.',
        startsAt: currentExam.startDateTime,
      });
    }

    if (now >= currentExam.endDateTime) {
      return res.status(403).json({
        message: 'This exam window has already closed.',
      });
    }

    if (currentExam.status !== 'ongoing') {
      return res.status(403).json({ message: 'This exam is not open for answering yet.' });
    }

    let attempt = await StudentExamAttempt.findOne({
      student: req.user._id,
      exam: examId,
    });

    if (attempt && attempt.status !== 'in_progress') {
      return res.status(403).json({ message: 'You have already completed this exam.' });
    }

    if (!attempt) {
      // [GROUPED QUESTIONS] Use group-aware shuffle so grouped questions stay together
      const shuffledQuestions = shuffleQuestionsGroupAware([...currentExam.questions]);
      const randomizedStructure = shuffledQuestions.map(q => {
        const shuffledAnswers = shuffleArray([...q.answers]);
        return {
          question: q._id,
          answers: shuffledAnswers.map(a => a._id)
        };
      });

      attempt = new StudentExamAttempt({
        student: req.user._id,
        exam: examId,
        startTime: now,
        randomizedQuestions: randomizedStructure,
      });

      try {
        await attempt.save();
      } catch (saveErr) {
        // If a concurrent request already created the attempt, fetch it instead of failing
        if (saveErr.code === 11000) {
          attempt = await StudentExamAttempt.findOne({
            student: req.user._id,
            exam: examId,
            status: 'in_progress'
          });
          if (!attempt) {
            throw new Error('Failed to retrieve concurrent attempt');
          }
        } else {
          throw saveErr; // Rethrow other errors
        }
      }
    }

    if (await autoSubmitIfExpired(attempt)) {
      return res.status(403).json({ message: 'Your exam time has expired and it was automatically submitted.' });
    }

    const remainingTimeSeconds = Math.floor((currentExam.endDateTime - now) / 1000);
    const resumed = resumeRunState(attempt, currentExam, now);
    if (resumed.changed) await attempt.save();

    const responseQuestions = [];
    const qMap = new Map();
    const decryptedExam = decryptExamQuestions(currentExam);
    decryptedExam.questions.forEach(q => qMap.set(String(q._id), q));

    attempt.randomizedQuestions.forEach(rq => {
      const fullQ = qMap.get(String(rq.question));
      if (fullQ) {
        const mappedAnswers = rq.answers.map(ansId => {
          const fullAns = fullQ.answers.find(a => String(a._id) === String(ansId));
          if (fullAns) {
            return { _id: fullAns._id, text: fullAns.text, image: fullAns.image || null }; // Exclude isCorrect
          }
          return null;
        }).filter(Boolean);

        responseQuestions.push({
          _id: fullQ._id,
          description: fullQ.description,
          images: fullQ.images,
          answers: mappedAnswers,
          // [GROUPED QUESTIONS] — pass group metadata so the exam player can display
          // a shared context/stem header above all questions in the same group.
          groupId: fullQ.groupId || null,
          groupContext: fullQ.groupContext || null,
          groupContextImages: fullQ.groupContextImages || [],
        });
      }
    });

    return res.json({
      attemptId: attempt._id,
      exam: {
        _id: currentExam._id,
        name: currentExam.name,
        description: currentExam.description,
        instructions: currentExam.instructions,
        passingThreshold: currentExam.passingThreshold,
      },
      rules: takerRules(currentExam),
      state: resumed.state,
      questions: responseQuestions,
      answers: Object.fromEntries(attempt.answers),
      remainingTimeSeconds,
      endDateTime: currentExam.endDateTime,
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Something went wrong. Please try again later.' });
  }
}

async function saveProgress(req, res) {
  try {
    const attemptId = req.params.attemptId;
    const { answers, state } = req.body;

    const attempt = await StudentExamAttempt.findById(attemptId);
    if (!attempt) return res.status(404).json({ message: 'Attempt not found' });

    if (attempt.student.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Unauthorized' });
    }

    const exam = await MockBoardExam.findById(attempt.exam);
    if (!exam) return res.status(404).json({ message: 'Exam not found' });
    if (!canTakeStudentExam(req.user, exam)) {
      return res.status(403).json({ message: 'You are not eligible for this exam.' });
    }
    const now = new Date();

    if (now >= exam.endDateTime) {
      await autoSubmitIfExpired(attempt);
      return res.status(403).json({ message: 'Exam window has closed. Your attempt was automatically submitted.' });
    }

    if (attempt.status !== 'in_progress') {
      return res.status(400).json({ message: 'Exam is no longer in progress' });
    }

    applyRunProgress(attempt, exam, { answers, state }, now);

    recordProgressMilestones(attempt);
    await attempt.save();

    res.json({ message: 'Progress saved' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Something went wrong. Please try again later.' });
  }
}

async function submitExam(req, res) {
  try {
    const attemptId = req.params.attemptId;

    const attempt = await StudentExamAttempt.findById(attemptId);
    if (!attempt) return res.status(404).json({ message: 'Attempt not found' });

    if (attempt.student.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Unauthorized' });
    }

    const exam = await MockBoardExam.findById(attempt.exam);
    if (!exam) return res.status(404).json({ message: 'Exam not found' });
    if (!canTakeStudentExam(req.user, exam)) {
      return res.status(403).json({ message: 'You are not eligible for this exam.' });
    }

    if (attempt.status !== 'in_progress') {
      return res.status(400).json({ message: 'Exam already submitted' });
    }

    const now = new Date();
    const GRACE_PERIOD_MS = 30000;

    if (now > new Date(exam.endDateTime.getTime() + GRACE_PERIOD_MS)) {
      attempt.lateSubmission = true;
    }

    attempt.status = 'submitted';
    attempt.endTime = now;

    applyRunProgress(attempt, exam, { answers: req.body.answers, state: req.body.state }, now);

    recordProgressMilestones(attempt);
    await calculateScore(attempt, exam);
    await attempt.save();

    res.json({ message: 'Exam submitted successfully' });

  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Something went wrong. Please try again later.' });
  }
}

async function getMyAttempts(req, res) {
  try {
    const attempts = await StudentExamAttempt.find({
      student: req.user._id,
      status: 'submitted',
    })
      .populate({
        path: 'exam',
        select: 'name resultsReleaseDate questions passingThreshold',
      })
      .populate({
        path: 'subjectScores.tag',
        select: 'name',
      })
      .sort({ startTime: -1 })
      .lean();

    const now = new Date();

    const enrichedAttempts = attempts
      .filter((attempt) => attempt.exam)
      .map((attempt) => {
        const exam = attempt.exam;
        const totalFromSubjects = (attempt.subjectScores || []).reduce(
          (sum, ss) => sum + (ss.total || 0),
          0
        );
        const totalItems = exam?.questions?.length || totalFromSubjects || 0;
        const resultsReleaseDate = exam?.resultsReleaseDate || null;
        const resultsReleased = Boolean(
          resultsReleaseDate && new Date(resultsReleaseDate) <= now
        );
        const threshold = (exam?.passingThreshold !== undefined && exam?.passingThreshold !== null)
          ? exam.passingThreshold
          : 70;

        const durationMinutes = attempt.endTime && attempt.startTime
          ? Math.round((new Date(attempt.endTime) - new Date(attempt.startTime)) / 60000)
          : null;

        const base = {
          id: attempt._id,
          examId: exam._id,
          examName: exam.name,
          date: attempt.startTime,
          durationMinutes,
          resultReleasedAt: resultsReleaseDate,
          resultsReleased,
        };

        if (!resultsReleased) {
          return {
            ...base,
            totalItems: null,
            rawScore: null,
            totalScore: null,
            status: null,
            passingThreshold: threshold,
            subjectScores: [],
          };
        }

        const pct = attemptPercentage(attempt, totalItems);
        const shown = attemptScoreOutOf(attempt, totalItems);
        let status = 'failed';
        if (pct >= threshold) status = 'passed';
        else if (pct >= threshold - 10) status = 'near_pass';

        return {
          ...base,
          totalItems,
          rawScore: shown.earned,
          totalScore: shown.total,
          status,
          passingThreshold: threshold,
          subjectScores: (attempt.subjectScores || []).map((ss) => ({
            name: ss.tag?.name || 'Unknown Subject',
            correct: ss.correct,
            total: ss.total,
          })),
        };
      });

    res.json({ attempts: enrichedAttempts });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Something went wrong. Please try again later.' });
  }
}

async function logViolation(req, res) {
  try {
    const attemptId = req.params.attemptId;
    const attempt = await StudentExamAttempt.findById(attemptId);

    if (!attempt) return res.status(404).json({ message: 'Attempt not found' });
    if (attempt.student.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Unauthorized' });
    }

    attempt.violations.push({
      type: req.body.type || 'suspicious_activity',
      reason: req.body.reason || 'Unknown',
      timestamp: new Date()
    });

    await attempt.save();
    res.json({ message: 'Violation logged' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error logging violation' });
  }
}

module.exports = {
  getAvailableExams,
  startExam,
  saveProgress,
  submitExam,
  getMyAttempts,
  logViolation,
};
