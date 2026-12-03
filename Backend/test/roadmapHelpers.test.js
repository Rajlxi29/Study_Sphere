import test from "node:test";
import assert from "node:assert/strict";
import {
  slugify,
  formatQuizQuestions,
  resolveTargetQuiz,
  formatNotebookRoadmap,
} from "../utils/roadmapFormatter.js";

test("slugify formats topic titles into URL slugs", () => {
  assert.equal(slugify("  Machine Learning 101! "), "machine-learning-101");
});

test("formatQuizQuestions matches answers case-insensitively and trims whitespace", () => {
  const formatted = formatQuizQuestions([
    {
      question: "What is 2+2?",
      options: ["3", "4", "5", "6"],
      correct_answer: " 4 ",
      explanation: "Basic math",
    },
  ]);
  assert.equal(formatted[0].correctIndex, 1);
  assert.equal(formatted[0].id, "q-1");
});

test("formatNotebookRoadmap maps section quizzes and flashcards cleanly", () => {
  const sample = {
    roadmap: {
      topic_name: "Python Basics",
      definition: "Intro to Python",
      subtopics: [
        {
          subtopic_name: "Variables",
          difficulty: "Low",
          definition: "Storing data",
          topics: [
            {
              name: "Integers",
              difficulty: "Low",
              definition: "Whole numbers",
              Links: "focus on articles",
              articles: ["https://docs.python.org"],
            },
          ],
        },
        {
          subtopic_name: "Control Flow",
          difficulty: "Medium",
          definition: "Loops and conditions",
          topics: [
            {
              name: "For Loops",
              difficulty: "Low",
              definition: "Iteration",
              Links: "https://www.youtube.com/watch?v=abcdefghijk",
              articles: [],
            },
          ],
        },
      ],
    },
    quiz: {
      questions: [
        {
          question: "General Q1",
          options: ["A", "B", "C", "D"],
          correct_answer: "B",
          explanation: "B is correct",
        },
      ],
      subtopic_quizzes: [
        {
          subtopic_name: "variables",
          questions: [
            {
              question: "Variables Q1",
              options: ["x=1", "1=x", "var", "let"],
              correct_answer: "x=1",
              explanation: "Python assignment",
            },
          ],
        },
        {
          subtopic_name: "Control Flow",
          questions: [
            {
              question: "Control Flow Q1",
              options: ["if", "for", "def", "class"],
              correct_answer: "for",
              explanation: "Iteration keyword",
            },
          ],
        },
      ],
    },
    flashcards: {
      cards: [{ front: "int", back: "Whole number type" }],
    },
  };

  const formatted = formatNotebookRoadmap(sample, "Python Basics");
  assert.equal(formatted.slug, "python-basics");
  assert.equal(formatted.nodes.length, 2);
  assert.equal(formatted.nodes[0].quiz.questions[0].question, "Variables Q1");
  assert.equal(formatted.nodes[1].quiz.questions[0].question, "Control Flow Q1");
  assert.equal(formatted.nodes[0].subtopics[0].video.youtubeId, null);
  assert.equal(formatted.nodes[1].subtopics[0].video.youtubeId, "abcdefghijk");
  assert.equal(formatted.flashcards.cards.length, 1);
  assert.equal(formatted.flashcards.cards[0].front, "int");

  // Verify resolveTargetQuiz returns distinct quizzes for each section node
  const r0 = resolveTargetQuiz(formatted, formatted.nodes[0].id);
  const r1 = resolveTargetQuiz(formatted, formatted.nodes[1].id);
  assert.equal(r0.targetQuiz.questions[0].question, "Variables Q1");
  assert.equal(r1.targetQuiz.questions[0].question, "Control Flow Q1");

  // Subtopic without dedicated leaf quiz falls back to parent node quiz cleanly
  const subRes = resolveTargetQuiz(formatted, formatted.nodes[1].subtopics[0].id);
  assert.equal(subRes.scope, "subtopic");
  assert.equal(subRes.fallbackQuiz.questions[0].question, "Control Flow Q1");
});
