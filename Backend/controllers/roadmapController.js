import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import Roadmap from "../model/Roadmap.js";
import Progress from "../model/Progress.js";
import User, { DEFAULT_BADGES } from "../model/User.js";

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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "../../");

// Helper to extract YouTube video ID from URL
function extractYouTubeId(url) {
  if (!url || typeof url !== "string") return null;
  const match = url.match(
    /(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=))([\w-]{11})/
  );
  return match ? match[1] : null;
}

// Helper to generate a URL-friendly slug
function slugify(text) {
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^\w-]+/g, "")
    .replace(/--+/g, "-");
}

// Helper to normalize LLM quiz questions into Frontend format
function formatQuizQuestions(rawQuestions = []) {
  return (rawQuestions || []).map((q, idx) => {
    const options = Array.isArray(q.options) ? q.options : [];
    const target = (q.correct_answer || "").trim().toLowerCase();
    let correctIndex = options.indexOf(q.correct_answer);
    if (correctIndex < 0 && target) {
      correctIndex = options.findIndex(
        (opt) => String(opt).trim().toLowerCase() === target
      );
    }
    return {
      id: `q-${idx + 1}`,
      question: q.question,
      options,
      correctIndex: correctIndex >= 0 ? correctIndex : 0,
      correctAnswer: q.correct_answer,
      explanation: q.explanation || "",
    };
  });
}

// Helper to resolve which quiz corresponds to a roadmap, section node, or subtopic ID
function resolveTargetQuiz(roadmap, id) {
  if (!roadmap) return null;
  if (roadmap.slug === id || (roadmap._id && roadmap._id.toString() === id)) {
    return { targetQuiz: roadmap.quiz, scope: "roadmap", node: null, sub: null };
  }

  for (const node of roadmap.nodes || []) {
    if (node.id === id) {
      return {
        targetQuiz: node.quiz && node.quiz.questions?.length ? node.quiz : roadmap.quiz,
        fallbackQuiz: roadmap.quiz,
        scope: "node",
        node,
        sub: null,
      };
    }

    for (const sub of node.subtopics || []) {
      const matchesSub =
        sub.id === id || (sub.items || []).some((it) => it.id === id);
      if (matchesSub) {
        return {
          targetQuiz: sub.quiz && sub.quiz.questions?.length ? sub.quiz : null,
          fallbackQuiz:
            node.quiz && node.quiz.questions?.length ? node.quiz : roadmap.quiz,
          scope: "subtopic",
          node,
          sub,
        };
      }
    }
  }

  return { targetQuiz: roadmap.quiz, fallbackQuiz: roadmap.quiz, scope: "roadmap", node: null, sub: null };
}

// Convert LangGraph pipeline response into the schema expected by Frontend
function formatNotebookRoadmap(notebookData, requestedTopic) {
  const roadmapRaw = notebookData.roadmap || {};
  const quizRaw = notebookData.quiz || {};

  const title = roadmapRaw.topic_name || requestedTopic;
  const slug = slugify(title);
  const description =
    roadmapRaw.definition || `Structured learning roadmap for ${title}`;
  const subtopicsRaw = roadmapRaw.subtopics || roadmapRaw.sutopics || [];

  let totalItemsCount = 0;

  const nodes = subtopicsRaw.map((sub, sIdx) => {
    const nodeId = `${slug}-section-${sIdx + 1}`;
    const topicsList = sub.topics || [];

    const subtopics = topicsList.map((t, tIdx) => {
      const subtopicId = `${nodeId}-topic-${tIdx + 1}`;
      const ytId = extractYouTubeId(t.Links);

      const items = [
        {
          id: `${subtopicId}-concept`,
          title: `Core: ${t.name}`,
          status: "not-started",
        },
        {
          id: `${subtopicId}-deepdive`,
          title: `Deep-Dive & Practical Notes`,
          status: "not-started",
        },
      ];

      totalItemsCount += items.length + 1;

      return {
        id: subtopicId,
        title: t.name,
        definition: t.definition || "",
        difficulty: t.difficulty || "Medium",
        status: "not-started",
        video: {
          url: t.Links && t.Links !== "focus on articles" ? t.Links : "",
          youtubeId: ytId || null,
          title: `${t.name} Tutorial`,
          channel: "LearnXYZ Curated Lecture",
          duration: "18:24",
          thumbnail: ytId
            ? `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`
            : "https://images.unsplash.com/photo-1516321318423-f06f85e504b3?w=600&auto=format&fit=crop&q=80",
        },
        articles: (t.articles || []).map((url, aIdx) => ({
          title: `${t.name} Resource ${aIdx + 1}`,
          url,
          source: url.includes("wikipedia")
            ? "Wikipedia"
            : url.includes("britannica")
            ? "Britannica"
            : "Reference Guide",
        })),
        items,
      };
    });

    totalItemsCount += 1;

    const subNorm = (sub.subtopic_name || "").trim().toLowerCase();
    const stQuizList = quizRaw.subtopic_quizzes || [];
    const stQuiz =
      stQuizList.find(
        (sq) => (sq.subtopic_name || "").trim().toLowerCase() === subNorm
      ) || stQuizList[sIdx];

    let nodeQuiz = null;
    if (stQuiz && stQuiz.questions && stQuiz.questions.length > 0) {
      nodeQuiz = {
        id: `${nodeId}-quiz`,
        title: `${sub.subtopic_name} Quiz`,
        topicId: nodeId,
        timePerQuestion: 30,
        questions: formatQuizQuestions(stQuiz.questions),
      };
    }

    return {
      id: nodeId,
      title: sub.subtopic_name,
      definition: sub.definition || "",
      difficulty: sub.difficulty || "Medium",
      status: "not-started",
      order: sIdx + 1,
      subtopics,
      quiz: nodeQuiz,
    };
  });

  // Convert quiz questions to Frontend format
  const questions = formatQuizQuestions(quizRaw.questions || []);

  const quiz = {
    id: `${slug}-quiz`,
    title: `${title} Section Mastery Quiz`,
    topicId: slug,
    timePerQuestion: 30,
    questions,
  };

  const rawCards =
    notebookData.flashcards?.cards ||
    (Array.isArray(notebookData.flashcards) ? notebookData.flashcards : []);
  const flashcards = {
    id: `${slug}-flashcards`,
    title: `${title} Flashcards`,
    cards: rawCards.map((c, idx) => ({
      id: `fc-${idx + 1}`,
      front: c.front || "",
      back: c.back || "",
    })),
  };

  return {
    slug,
    title,
    description,
    category: "Specialized Curriculum",
    difficulty: "Intermediate",
    estimatedHours: Math.max(25, nodes.length * 15),
    totalTopics: totalItemsCount,
    nodes,
    quiz,
    flashcards,
    rawResponse: notebookData,
  };
}

const FASTAPI_URL = process.env.FASTAPI_URL || "http://127.0.0.1:8000";

// Call the FastAPI service running LangGraph pipeline
async function fetchRoadmapFromFastAPI(payload) {
  const body = typeof payload === "string" ? { topic: payload } : payload;
  try {
    const response = await fetch(`${FASTAPI_URL}/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`FastAPI error (${response.status}): ${errText}`);
    }

    const data = await response.json();
    return data;
  } catch (err) {
    if (err.cause?.code === "ECONNREFUSED" || err.message.includes("fetch failed")) {
      throw new Error(
        `FastAPI service is not running on ${FASTAPI_URL}. Run 'npm run fastapi' inside Backend/ or 'python fastapi_app.py'.`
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
    res.status(500).json({ message: error.message || "Failed to build roadmap." });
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
