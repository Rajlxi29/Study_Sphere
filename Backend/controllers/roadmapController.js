import http from "http";
import https from "https";
import mongoose from "mongoose";
import Roadmap from "../model/Roadmap.js";
import Progress from "../model/Progress.js";
import User, { DEFAULT_BADGES } from "../model/User.js";
import {
  slugify,
  formatQuizQuestions,
  resolveTargetQuiz,
  formatNotebookRoadmap,
} from "../utils/roadmapFormatter.js";

// Recompute user stats, daily streak, and earned badges
async function syncUserStatsAndBadges(userId, recordActivity = false) {
  if (!userId) return;
  const user = await User.findById(userId);
  if (!user) return;

  const allProgress = await Progress.find({ userId }).lean();
  const totalTopicsCompleted = allProgress.reduce(
    (sum, p) => sum + (p.completedCount || 0),
    0
  );

  const allQuizEntries = allProgress.flatMap((p) => p.quizScores || []);
  const totalQuizzesTaken = allQuizEntries.length;
  const averageQuizScore =
    totalQuizzesTaken > 0
      ? Math.round(
          allQuizEntries.reduce((sum, q) => sum + (q.score || 0), 0) / totalQuizzesTaken
        )
      : 0;
  const maxQuizScore = allQuizEntries.reduce((max, q) => Math.max(max, q.score || 0), 0);

  let streak = user.streak || 0;
  let lastActiveDate = user.lastActiveDate || null;

  if (recordActivity) {
    const today = new Date().toISOString().split("T")[0];
    if (lastActiveDate !== today) {
      const yesterdayDate = new Date();
      yesterdayDate.setUTCDate(yesterdayDate.getUTCDate() - 1);
      const yesterday = yesterdayDate.toISOString().split("T")[0];
      streak = lastActiveDate === yesterday ? streak + 1 : 1;
      lastActiveDate = today;
    } else if (streak === 0) {
      streak = 1;
    }
  }

  const earnedMap = {
    "first-roadmap": allProgress.length >= 1,
    "topic-explorer": totalTopicsCompleted >= 5,
    "quiz-starter": totalQuizzesTaken >= 1,
    "quiz-master": maxQuizScore >= 80,
    "streak-3": streak >= 3,
    "streak-7": streak >= 7,
  };

  const baseBadges =
    Array.isArray(user.badges) && user.badges.length > 0 ? user.badges : DEFAULT_BADGES;
  const badges = baseBadges.map((b) => ({
    ...b,
    earned: Boolean(b.earned || earnedMap[b.id]),
  }));

  user.totalTopicsCompleted = totalTopicsCompleted;
  user.totalQuizzesTaken = totalQuizzesTaken;
  user.averageQuizScore = averageQuizScore;
  user.streak = streak;
  user.lastActiveDate = lastActiveDate;
  user.badges = badges;
  await user.save();
}

const FASTAPI_URL = process.env.FASTAPI_URL || "http://127.0.0.1:8000";
const FASTAPI_TIMEOUT_MS = Number(process.env.FASTAPI_TIMEOUT_MS || 10 * 60 * 1000);

// Post JSON with an explicit long timeout (Node's native fetch defaults to a 300s headersTimeout)
function postJson(urlString, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const transport = parsed.protocol === "https:" ? https : http;
    const body = JSON.stringify(payload);

    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode || 500, text });
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      const err = new Error(`FastAPI request timed out after ${Math.round(timeoutMs / 1000)}s`);
      err.code = "ETIMEDOUT";
      req.destroy(err);
    });

    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// Call the FastAPI service running the LangGraph pipeline
async function fetchRoadmapFromFastAPI(payload) {
  const body = typeof payload === "string" ? { topic: payload } : payload;
  try {
    const { status, text } = await postJson(
      `${FASTAPI_URL}/generate`,
      body,
      FASTAPI_TIMEOUT_MS
    );

    if (status < 200 || status >= 300) {
      let detail = text;
      try {
        const parsed = JSON.parse(text);
        if (parsed?.detail) detail = parsed.detail;
      } catch {
        // Keep raw text
      }
      const err = new Error(detail || `FastAPI error (${status})`);
      err.status = status;
      throw err;
    }

    return JSON.parse(text);
  } catch (err) {
    const code = err.code || err.cause?.code;
    if (code === "ECONNREFUSED") {
      throw new Error(
        `FastAPI service is not running on ${FASTAPI_URL}. Run 'npm run fastapi' inside Backend/ or 'python fastapi_app.py'.`
      );
    }
    if (code === "ETIMEDOUT") {
      throw new Error(
        `FastAPI generation timed out while processing "${body.topic}" (${err.message}). Check the FastAPI terminal logs.`
      );
    }
    if (code === "ECONNRESET" || code === "EPIPE") {
      throw new Error(
        `FastAPI closed the connection unexpectedly while generating "${body.topic}" (${code}). Check the FastAPI terminal logs.`
      );
    }
    throw err;
  }
}

// Generate a targeted quiz for a specific subtopic via FastAPI (non-fatal if offline)
async function fetchFocusedQuizFromFastAPI(payload) {
  try {
    const response = await fetch(`${FASTAPI_URL}/generate-quiz`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data?.quiz || null;
  } catch {
    return null;
  }
}

// ─── API Controllers ─────────────────────────────────────────────────────────

// POST /api/roadmaps/generate
// Receives topic (and optional syllabus file/context), calls FastAPI LangGraph endpoint,
// stores in MongoDB, and initializes user progress.
export const generateRoadmap = async (req, res) => {
  try {
    const { topic, fileName, fileContentBase64, knowledgeLevel, goal } = req.body;
    const rawTopic = (topic && topic.trim()) || (fileName ? fileName.replace(/\.(pdf|docx|txt|md)$/i, "").trim() : "");
    if (!rawTopic) {
      return res.status(400).json({ message: "Topic name or syllabus file is required." });
    }

    const cleanTopic = rawTopic;
    const potentialSlug = slugify(cleanTopic);
    const hasCustomContext = Boolean(fileContentBase64 || knowledgeLevel || goal);

    let roadmap = null;
    if (!hasCustomContext) {
      const escapedTopic = cleanTopic.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      roadmap = await Roadmap.findOne({
        $or: [
          { slug: potentialSlug },
          { title: new RegExp(`^${escapedTopic}$`, "i") },
        ],
      });
    }

    // 2. If new roadmap request (or custom syllabus/level/goal), call FastAPI
    if (!roadmap) {
      let previousScore = null;
      if (req.user && typeof req.user.averageQuizScore === "number" && req.user.averageQuizScore > 0) {
        previousScore = `${req.user.averageQuizScore}%`;
      }

      console.log(`Generating new roadmap for "${cleanTopic}" via FastAPI service...`);
      const notebookResponse = await fetchRoadmapFromFastAPI({
        topic: cleanTopic,
        previous_score: previousScore,
        knowledge_level: knowledgeLevel || null,
        goal: goal || null,
        file_name: fileName || null,
        file_content_base64: fileContentBase64 || null,
      });

      if (!notebookResponse || !notebookResponse.roadmap) {
        return res.status(500).json({
          message: "No roadmap structure was returned by the AI engine.",
        });
      }

      // Format response and save into MongoDB
      const formatted = formatNotebookRoadmap(notebookResponse, cleanTopic);
      const existingSlug = await Roadmap.findOne({ slug: formatted.slug }).select("_id").lean();
      if (existingSlug) {
        formatted.slug = `${formatted.slug}-${Date.now().toString(36)}`;
      }
      if (req.user) {
        formatted.userId = req.user._id;
      }

      roadmap = await Roadmap.create(formatted);
      console.log(`New roadmap successfully built and saved: "${roadmap.title}" (${roadmap.slug})`);
    }

    // 3. Setup progress record for the user
    let progress = null;
    if (req.user) {
      progress = await Progress.findOne({
        userId: req.user._id,
        roadmapId: roadmap._id,
      });

      if (!progress) {
        progress = await Progress.create({
          userId: req.user._id,
          roadmapId: roadmap._id,
          roadmapSlug: roadmap.slug,
          topicProgress: {},
          totalCount: roadmap.totalTopics || 20,
          completedCount: 0,
          progressPercentage: 0,
        });
      }
      await syncUserStatsAndBadges(req.user._id, true);
    }

    res.status(200).json({
      success: true,
      roadmap,
      progress,
    });
  } catch (error) {
    console.error("generateRoadmap error:", error);
    res.status(error.status || 500).json({ message: error.message || "Failed to build roadmap." });
  }
};

// GET /api/roadmaps
export const getAllRoadmaps = async (req, res) => {
  try {
    const query = req.user
      ? { $or: [{ userId: req.user._id }, { userId: null }] }
      : { userId: null };
    const roadmaps = await Roadmap.find(query).sort({ createdAt: -1 }).lean();

    let userProgressMap = {};
    if (req.user) {
      const progressList = await Progress.find({ userId: req.user._id }).lean();
      progressList.forEach((p) => {
        userProgressMap[p.roadmapId.toString()] = p;
      });
    }

    const enriched = roadmaps.map((r) => {
      const p = userProgressMap[r._id.toString()];
      return {
        ...r,
        progress: p ? p.progressPercentage : 0,
        completedCount: p ? p.completedCount : 0,
      };
    });

    res.status(200).json(enriched);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET /api/roadmaps/:id
export const getRoadmapById = async (req, res) => {
  try {
    const { id } = req.params;

    const roadmap = await Roadmap.findOne({
      $or: [
        { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null },
        { slug: id },
        { "nodes.id": id },
        { "nodes.subtopics.id": id },
      ],
    }).lean();

    if (!roadmap) {
      return res.status(404).json({ message: "Roadmap not found" });
    }

    // Attach user's progress status to nodes
    let userProgress = null;
    if (req.user) {
      userProgress = await Progress.findOne({
        userId: req.user._id,
        roadmapId: roadmap._id,
      }).lean();

      if (userProgress && userProgress.topicProgress) {
        const tp = userProgress.topicProgress;
        roadmap.nodes = (roadmap.nodes || []).map((node) => {
          const nodeStatus = tp[node.id] || "not-started";
          const subtopics = (node.subtopics || []).map((sub) => {
            const subStatus = tp[sub.id] || "not-started";
            const items = (sub.items || []).map((item) => ({
              ...item,
              status: tp[item.id] || "not-started",
            }));
            return {
              ...sub,
              status: subStatus,
              items,
            };
          });

          return {
            ...node,
            status: nodeStatus,
            subtopics,
          };
        });
      }
    }

    res.status(200).json({
      ...roadmap,
      userProgress,
      overallProgress: userProgress ? userProgress.progressPercentage : 0,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// PATCH /api/roadmaps/:id/progress
// Tracks user completion progress for each topic / subtopic in MongoDB
export const updateProgress = async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: "Must be logged in to track progress." });
    }

    const { id } = req.params;
    const { itemId, status } = req.body;

    if (!itemId || !status) {
      return res.status(400).json({ message: "itemId and status are required." });
    }

    const roadmap = await Roadmap.findOne({
      $or: [{ _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }, { slug: id }],
    });

    if (!roadmap) {
      return res.status(404).json({ message: "Roadmap not found" });
    }

    let progress = await Progress.findOne({
      userId: req.user._id,
      roadmapId: roadmap._id,
    });

    if (!progress) {
      progress = new Progress({
        userId: req.user._id,
        roadmapId: roadmap._id,
        roadmapSlug: roadmap.slug,
        topicProgress: new Map(),
        totalCount: roadmap.totalTopics || 20,
      });
    }

    progress.topicProgress.set(itemId, status);

    // Count completed items
    let completed = 0;
    for (const [k, val] of progress.topicProgress.entries()) {
      if (val === "completed") completed++;
    }

    const total = Math.max(roadmap.totalTopics || 1, progress.totalCount || 1, completed);
    progress.completedCount = completed;
    progress.progressPercentage = Math.min(100, Math.round((completed / total) * 100));
    progress.lastAccessedAt = new Date();

    await progress.save();

    // Update user stats, streak, and badges
    await syncUserStatsAndBadges(req.user._id, true);

    res.status(200).json({
      success: true,
      progressPercentage: progress.progressPercentage,
      completedCount: progress.completedCount,
      topicProgress: Object.fromEntries(progress.topicProgress),
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET /api/roadmaps/:id/quiz
export const getRoadmapQuiz = async (req, res) => {
  try {
    const { id } = req.params;
    const roadmap = await Roadmap.findOne({
      $or: [
        { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null },
        { slug: id },
        { "nodes.id": id },
        { "nodes.subtopics.id": id },
        { "nodes.subtopics.items.id": id },
      ],
    });

    if (!roadmap) {
      return res.status(404).json({ message: "Quiz not found for this roadmap." });
    }

    const resolved = resolveTargetQuiz(roadmap, id);
    let targetQuiz = resolved?.targetQuiz;

    // If a specific subtopic was requested and doesn't yet have its own dedicated quiz,
    // generate one on demand via FastAPI (using user's latest quiz score if available)
    if (resolved?.scope === "subtopic" && resolved.sub && !targetQuiz) {
      let prevScoreStr = null;
      if (req.user) {
        const progress = await Progress.findOne({
          userId: req.user._id,
          roadmapId: roadmap._id,
        }).lean();
        const scores = progress?.quizScores || [];
        if (scores.length > 0) {
          prevScoreStr = `${scores[scores.length - 1].score}%`;
        }
      }

      const generated = await fetchFocusedQuizFromFastAPI({
        topic: roadmap.title,
        subtopic_name: resolved.sub.title,
        previous_score: prevScoreStr,
      });

      if (generated && Array.isArray(generated.questions) && generated.questions.length > 0) {
        targetQuiz = {
          id: `${resolved.sub.id}-quiz`,
          title: `${resolved.sub.title} Quiz`,
          topicId: resolved.sub.id,
          timePerQuestion: 30,
          questions: formatQuizQuestions(generated.questions),
        };
        resolved.sub.quiz = targetQuiz;
        roadmap.markModified("nodes");
        await roadmap.save();
      }
    }

    if (!targetQuiz) {
      targetQuiz = resolved?.fallbackQuiz || roadmap.quiz;
    }

    if (!targetQuiz || !targetQuiz.questions) {
      return res.status(404).json({ message: "Quiz not found." });
    }

    res.status(200).json(targetQuiz);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET /api/roadmaps/:id/flashcards
export const getRoadmapFlashcards = async (req, res) => {
  try {
    const { id } = req.params;
    const roadmap = await Roadmap.findOne({
      $or: [
        { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null },
        { slug: id },
        { "nodes.id": id },
        { "nodes.subtopics.id": id },
      ],
    }).lean();

    if (!roadmap) {
      return res.status(404).json({ message: "Roadmap not found." });
    }

    const storedCards = roadmap.flashcards?.cards;
    const rawCards = roadmap.rawResponse?.flashcards?.cards;
    const sourceCards =
      Array.isArray(storedCards) && storedCards.length > 0
        ? storedCards
        : Array.isArray(rawCards)
        ? rawCards
        : [];

    const cards = sourceCards.map((c, idx) => ({
      id: c.id || `fc-${idx + 1}`,
      front: c.front || "",
      back: c.back || "",
    }));

    res.status(200).json({
      id: roadmap.flashcards?.id || `${roadmap.slug}-flashcards`,
      title: roadmap.flashcards?.title || `${roadmap.title} Flashcards`,
      roadmapSlug: roadmap.slug,
      cards,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// POST /api/roadmaps/:id/quiz/submit
export const submitQuiz = async (req, res) => {
  try {
    const { id } = req.params;
    const { answers } = req.body;

    const roadmap = await Roadmap.findOne({
      $or: [
        { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null },
        { slug: id },
        { "nodes.id": id },
        { "nodes.subtopics.id": id },
        { "nodes.subtopics.items.id": id },
      ],
    });

    if (!roadmap) {
      return res.status(404).json({ message: "Quiz not found." });
    }

    const resolved = resolveTargetQuiz(roadmap, id);
    const targetQuiz = resolved?.targetQuiz || resolved?.fallbackQuiz || roadmap.quiz;

    if (!targetQuiz || !targetQuiz.questions || targetQuiz.questions.length === 0) {
      return res.status(404).json({ message: "Quiz not found." });
    }

    const questions = targetQuiz.questions;
    let correctCount = 0;

    questions.forEach((q, idx) => {
      if (answers && answers[idx] === q.correctIndex) {
        correctCount++;
      }
    });

    const score = Math.round((correctCount / questions.length) * 100);
    const passed = score >= 60;

    if (req.user) {
      let progress = await Progress.findOne({
        userId: req.user._id,
        roadmapId: roadmap._id,
      });

      if (!progress) {
        progress = new Progress({
          userId: req.user._id,
          roadmapId: roadmap._id,
          roadmapSlug: roadmap.slug,
          topicProgress: new Map(),
        });
      }

      progress.quizScores.push({
        quizId: targetQuiz.id || id || `${roadmap.slug}-quiz`,
        quizTitle: targetQuiz.title || `${roadmap.title} Quiz`,
        score,
        correctCount,
        totalQuestions: questions.length,
        passed,
        takenAt: new Date(),
      });

      await progress.save();
      await syncUserStatsAndBadges(req.user._id, true);
    }

    res.status(200).json({
      success: true,
      score,
      correctCount,
      totalQuestions: questions.length,
      passed,
      quiz: targetQuiz,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET /api/roadmaps/user/dashboard-summary
export const getDashboardSummary = async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: "Not authorized" });
    }

    const user = await User.findById(req.user._id).select("-password").lean();
    if (user) {
      user.joinedAt = user.createdAt;
      if (!Array.isArray(user.badges) || user.badges.length === 0) {
        user.badges = DEFAULT_BADGES;
      }
    }
    const progressList = await Progress.find({ userId: req.user._id })
      .populate("roadmapId")
      .sort({ lastAccessedAt: -1 })
      .lean();

    const syllabi = progressList
      .filter((p) => p.roadmapId)
      .map((p) => ({
        id: p.roadmapId.slug || p.roadmapId._id,
        title: p.roadmapId.title,
        uploadedAt: p.createdAt ? p.createdAt.toISOString().split("T")[0] : new Date().toISOString().split("T")[0],
        progress: p.progressPercentage || 0,
        completedCount: p.completedCount || 0,
        totalTopics: p.totalCount || p.roadmapId.totalTopics || 20,
      }));

    const quizResults = progressList
      .flatMap((p) =>
        (p.quizScores || []).map((qs) => ({
          quizId: qs.quizId,
          title: qs.quizTitle || `${p.roadmapId?.title || p.roadmapSlug || "Topic"} Quiz`,
          score: qs.score,
          date: qs.takenAt ? new Date(qs.takenAt).toLocaleDateString() : "",
          takenAt: qs.takenAt ? new Date(qs.takenAt).getTime() : 0,
        }))
      )
      .sort((a, b) => b.takenAt - a.takenAt);

    res.status(200).json({
      user,
      syllabi,
      quizResults,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// DELETE /api/roadmaps/:id
export const deleteRoadmap = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ message: "Syllabus ID is required." });
    }

    const conditions = [{ slug: id }];
    if (mongoose.Types.ObjectId.isValid(id) && id.length === 24) {
      conditions.push({ _id: id });
    }

    const roadmap = await Roadmap.findOne({ $or: conditions });

    if (roadmap) {
      const progressConditions = [
        { roadmapId: roadmap._id },
        { roadmapSlug: roadmap.slug },
        { roadmapSlug: id },
      ];
      if (mongoose.Types.ObjectId.isValid(id) && id.length === 24) {
        progressConditions.push({ roadmapId: id });
      }

      if (req.user) {
        await Progress.deleteMany({
          userId: req.user._id,
          $or: progressConditions,
        });

        // If the user created this roadmap or it has no owner, delete all its progress & remove roadmap
        if (!roadmap.userId || roadmap.userId.toString() === req.user._id.toString()) {
          await Progress.deleteMany({ $or: progressConditions });
          await Roadmap.findByIdAndDelete(roadmap._id);
        }
      } else {
        // Unauthenticated / local fallback
        if (!roadmap.userId) {
          await Progress.deleteMany({ $or: progressConditions });
          await Roadmap.findByIdAndDelete(roadmap._id);
        }
      }
    } else {
      // If roadmap was already removed or only progress remains
      const progressConditions = [{ roadmapSlug: id }];
      if (mongoose.Types.ObjectId.isValid(id) && id.length === 24) {
        progressConditions.push({ roadmapId: id });
      }

      if (req.user) {
        await Progress.deleteMany({
          userId: req.user._id,
          $or: progressConditions,
        });
      } else {
        await Progress.deleteMany({ $or: progressConditions });
      }
    }

    res.status(200).json({
      success: true,
      message: "Syllabus deleted successfully.",
    });
  } catch (error) {
    console.error("deleteRoadmap error:", error);
    res.status(500).json({ message: error.message || "Failed to delete syllabus." });
  }
};
