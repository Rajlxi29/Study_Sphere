// Pure roadmap & quiz formatting/resolution helpers (zero external dependencies)

// Helper to extract YouTube video ID from URL
export function extractYouTubeId(url) {
  if (!url || typeof url !== "string") return null;
  const match = url.match(
    /(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=))([\w-]{11})/
  );
  return match ? match[1] : null;
}

// Helper to generate a URL-friendly slug
export function slugify(text) {
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^\w-]+/g, "")
    .replace(/--+/g, "-");
}

// Helper to normalize LLM quiz questions into Frontend format
export function formatQuizQuestions(rawQuestions = []) {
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
export function resolveTargetQuiz(roadmap, id) {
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
export function formatNotebookRoadmap(notebookData, requestedTopic) {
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
