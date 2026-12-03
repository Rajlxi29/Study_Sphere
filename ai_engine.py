import os
import io
import time
import base64
import hashlib
import zipfile
import subprocess
import tempfile
import xml.etree.ElementTree as ET
import concurrent.futures
from typing import TypedDict, List, Literal, Any
from dotenv import load_dotenv
from pathlib import Path

from langchain.messages import SystemMessage, HumanMessage
from langchain_google_genai import ChatGoogleGenerativeAI
from googleapiclient.discovery import build
from langgraph.graph import StateGraph, START, END
from pydantic import BaseModel
from tavily import TavilyClient

# Load environment variables
project_root = Path(__file__).resolve().parent
load_dotenv(project_root / ".env")
load_dotenv(project_root / "Backend" / ".env")

# Initialize Clients safely (lazy fallback if API keys are missing)
PRIMARY_GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-3.6-flash").strip() or "gemini-3.6-flash"
FALLBACK_GEMINI_MODELS = [
    m.strip()
    for m in os.getenv("GEMINI_FALLBACK_MODELS", "gemini-2.5-flash,gemini-2.5-flash-lite").split(",")
    if m.strip()
]
_model_cache: dict[str, ChatGoogleGenerativeAI] = {}

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")
if GEMINI_API_KEY:
    model = ChatGoogleGenerativeAI(
        model=PRIMARY_GEMINI_MODEL,
        api_key=GEMINI_API_KEY,
        temperature=0
    )
    _model_cache[PRIMARY_GEMINI_MODEL] = model
else:
    model = None
    print("[WARNING] GEMINI_API_KEY is not set. Roadmap and quiz generation will fail until configured.")

TAVILY_API_KEY = os.getenv("TAVILY_API_KEY")
if TAVILY_API_KEY:
    tavily_client = TavilyClient(api_key=TAVILY_API_KEY)
else:
    tavily_client = None
    print("[WARNING] TAVILY_API_KEY is not set. Article search will return empty lists.")

YOUTUBE_API_KEY = os.getenv("YOUTUBE_API_KEY")
if YOUTUBE_API_KEY:
    youtube_client = build("youtube", "v3", developerKey=YOUTUBE_API_KEY)
else:
    youtube_client = None
    print("[WARNING] YOUTUBE_API_KEY is not set. YouTube search will return fallback links.")

# ==========================================
# STATE & MODELS
# ==========================================

class SubjectState(TypedDict, total=False):
    topic: str
    previous_score: str | None
    knowledge_level: str | None
    goal: str | None
    syllabus_text: str | None
    roadmap: dict[str, Any]
    quiz: dict[str, Any]
    flashcards: dict[str, Any]

class Topic(BaseModel):
    name: str
    difficulty: Literal["High", "Medium", "Low"]
    definition: str
    Links: str
    articles: List[str]

class Subtopic(BaseModel):
    subtopic_name: str
    difficulty: Literal["High", "Medium", "Low"]
    definition: str
    topics: List[Topic]

class MindMap(BaseModel):
    topic_name: str
    definition: str
    subtopics: List[Subtopic]

def _get_model(model_name: str | None = None):
    global model
    target = model_name or PRIMARY_GEMINI_MODEL
    if target in _model_cache:
        return _model_cache[target]

    key = os.getenv("GEMINI_API_KEY")
    if not key:
        raise RuntimeError("GEMINI_API_KEY is not configured in environment variables.")

    instance = ChatGoogleGenerativeAI(
        model=target,
        api_key=key,
        temperature=0,
    )
    _model_cache[target] = instance
    if target == PRIMARY_GEMINI_MODEL and model is None:
        model = instance
    return instance


def _is_transient_or_unavailable_model_error(err: Exception) -> tuple[bool, bool]:
    """Return (is_transient_503_429, is_model_not_found)."""
    msg = str(err).lower()
    is_transient = any(
        tok in msg
        for tok in ("503", "unavailable", "high demand", "overloaded", "429", "resource_exhausted", "rate limit")
    )
    is_not_found = any(tok in msg for tok in ("404", "not_found", "not found", "is not supported"))
    return is_transient, is_not_found


def invoke_structured_with_retry(schema, messages, max_retries: int = 2):
    """Invoke structured output LLM with exponential backoff on 503/429 and model fallbacks."""
    candidates: list[str] = []
    for name in [PRIMARY_GEMINI_MODEL, *FALLBACK_GEMINI_MODELS]:
        if name and name not in candidates:
            candidates.append(name)

    last_error: Exception | None = None
    for idx, model_name in enumerate(candidates):
        llm = _get_model(model_name)
        runner = llm.with_structured_output(schema)

        for attempt in range(max_retries + 1):
            try:
                return runner.invoke(messages)
            except Exception as exc:
                last_error = exc
                is_transient, is_not_found = _is_transient_or_unavailable_model_error(exc)

                if is_not_found:
                    print(f"[WARNING] Model '{model_name}' unavailable/not found, trying next fallback...")
                    break

                if is_transient and attempt < max_retries:
                    delay = 1.0 * (2 ** attempt)
                    print(
                        f"[WARNING] Model '{model_name}' returned transient error (attempt {attempt + 1}/{max_retries + 1}): {exc}. Retrying in {delay:.1f}s..."
                    )
                    time.sleep(delay)
                    continue

                if is_transient and idx < len(candidates) - 1:
                    print(
                        f"[WARNING] Model '{model_name}' overloaded after retries. Falling back to '{candidates[idx + 1]}'..."
                    )
                    break

                raise

    if last_error is not None:
        raise last_error
    raise RuntimeError("No Gemini models configured.")


struct_model = model.with_structured_output(MindMap) if model else None

class Question(BaseModel):
    question: str
    options: List[str]
    correct_answer: str
    explanation: str

class SubtopicQuiz(BaseModel):
    subtopic_name: str
    questions: List[Question]

class Quiz(BaseModel):
    questions: List[Question]
    subtopic_quizzes: List[SubtopicQuiz] = []

class FocusedQuiz(BaseModel):
    questions: List[Question]

quiz_struct_model = model.with_structured_output(Quiz) if model else None
focused_quiz_struct_model = model.with_structured_output(FocusedQuiz) if model else None

class Flashcard(BaseModel):
    front: str
    back: str

class FlashcardDeck(BaseModel):
    cards: List[Flashcard]

flashcard_struct_model = model.with_structured_output(FlashcardDeck) if model else None

# ==========================================
# PROMPTS
# ==========================================

prompt = """You are an expert learning-roadmap generator.

Your task is to create a structured learning roadmap for any topic provided by the user.

The roadmap must organize the topic from foundational concepts to advanced concepts and should help a learner understand what they should learn and in what order.

Follow these rules:

1. Identify the major subtopics required to understand the given topic.
2. Arrange the subtopics in a logical learning sequence, generally from foundational concepts to advanced concepts.
3. For every subtopic:
   - Provide a clear subtopic name.
   - Assign a difficulty level: "Low", "Medium", or "High".
   - Give a moderate amount of description about the topic
   - Identify the important concepts/topics that should be learned within that subtopic.
4. For every topic inside a subtopic:
   - Provide a concise and meaningful topic name.
   - Give a moderate amount of description about the topic
   - Assign a difficulty level: "Low", "Medium", or "High".
   - generate a youtube video link for the topic (give only the links for the youtube videos that exists don't try to make up links else write focus on articles)
   - 2-3 articles for the topic
5. Include prerequisite concepts before concepts that depend on them.
6. Do not include unnecessary or highly specialized concepts unless they are important for understanding the topic.
7. The roadmap should be comprehensive enough for a learner to progress from beginner to advanced level.
8. Avoid duplicate topics.
9. Difficulty should represent the relative complexity of learning the concept, not its importance.
10. The number of subtopics and topics should depend on the complexity of the input topic. Do not use a fixed number.
11. Return only the structured output defined by the provided schema. Do not return explanations, Markdown, comments, or additional text.

The input will be a topic that the user wants to learn.

return only in json format

not any other format

Generate the learning roadmap for that topic."""

quiz_prompt = """You are an expert quiz generator.
Generate a multiple-choice quiz for the topic provided by the user.
Generate 5 general questions for the main topic.
Additionally, generate 3 specific questions for EACH of the subtopics listed in the roadmap.

For each question:
- Provide the question text.
- Provide 4 options.
- Specify the exact correct answer (must match one of the options).
- Provide a short explanation of why the answer is correct."""

flashcard_prompt = """You are an expert Spaced Repetition System (SRS) content creator.
Generate a deck of flashcards for the topic provided by the user.
Generate 10 high-yield flashcards covering the most important concepts, definitions, and facts.

For each flashcard:
- Provide the 'front' of the card (a clear, concise question or term).
- Provide the 'back' of the card (a clear, accurate, and easily digestible answer or definition)."""

# ==========================================
# SEARCH FUNCTIONS
# ==========================================

def search_articles(query: str, max_results: int = 3) -> List[str]:
    if not tavily_client:
        return []
    try:
        response = tavily_client.search(
            query=f"{query} tutorial explanation",
            search_depth="basic",
            max_results=max_results,
        )
        return [r["url"] for r in response.get("results", [])]
    except Exception as e:
        print(f"Article search failed for '{query}': {e}")
        return []

def search_best_youtube_video(query: str) -> str:
    if not youtube_client:
        return "focus on articles"
    try:
        request = youtube_client.search().list(
            q=query,
            part="snippet",
            type="video",
            maxResults=1,
            relevanceLanguage="en",
            safeSearch="strict",
            order="relevance",
        )
        response = request.execute()
        items = response.get("items", [])
        if items:
            video_id = items[0]["id"]["videoId"]
            return f"https://www.youtube.com/watch?v={video_id}"
        return "focus on articles"
    except Exception as e:
        print(f"YouTube search failed for '{query}': {e}")
        return "focus on articles"

# ==========================================
# GRAPH NODES
# ==========================================

def roadmapnode(state: SubjectState):
    dynamic_prompt = prompt

    k_level = state.get("knowledge_level")
    goal = state.get("goal")
    syllabus_text = state.get("syllabus_text")

    if k_level or goal or syllabus_text:
        dynamic_prompt += "\n\nAdditional Context:\n"
        if k_level:
            dynamic_prompt += f"- The user's current knowledge level is: {k_level}. Tailor the depth of the roadmap accordingly.\n"
        if goal:
            dynamic_prompt += f"- The user's learning goal is: {goal}. Focus the topics to specifically help them achieve this goal.\n"
        if syllabus_text:
            trimmed = syllabus_text.strip()[:12000]
            dynamic_prompt += (
                "- Use the following uploaded syllabus content as the primary curriculum outline "
                "(preserve its units, topics, and logical sequence):\n"
                f"---\n{trimmed}\n---\n"
            )

    sysquery = SystemMessage(content=dynamic_prompt)
    humquery = HumanMessage(content=state["topic"])
    query = [sysquery, humquery]

    response = invoke_structured_with_retry(MindMap, query)
    roadmap = response.model_dump()
    return {"roadmap": roadmap}

def quiznode(state: SubjectState):
    dynamic_prompt = quiz_prompt
    
    # In-Context Progressive Quiz Logic
    prev_score_str = state.get("previous_score")
    if prev_score_str:
        dynamic_prompt += f"\n\nContext: The user scored {prev_score_str} on their previous quiz related to this topic. "
        dynamic_prompt += "If the score is low (e.g., under 50%), generate an easier, foundational-level quiz. "
        dynamic_prompt += "If the score is high (e.g., over 80%), generate a highly advanced, challenging quiz to push their limits."

    roadmap = state.get("roadmap", {})
    subtopics = [sub.get("subtopic_name", "") for sub in roadmap.get("subtopics", [])]
    if subtopics:
        dynamic_prompt += (
            "\n\nThe roadmap includes the following subtopics (use these EXACT subtopic_name values in subtopic_quizzes):\n"
            + "\n".join([f"- {s}" for s in subtopics])
        )

    sysquery = SystemMessage(content=dynamic_prompt)
    humquery = HumanMessage(content=state["topic"])
    query = [sysquery, humquery]

    response = invoke_structured_with_retry(Quiz, query)
    quiz = response.model_dump()
    return {"quiz": quiz}

def flashcardnode(state: SubjectState):
    sysquery = SystemMessage(content=flashcard_prompt)
    humquery = HumanMessage(content=state["topic"])
    query = [sysquery, humquery]

    response = invoke_structured_with_retry(FlashcardDeck, query)
    flashcards = response.model_dump()
    return {"flashcards": flashcards}

def fast_youtube_node(state: SubjectState):
    roadmap = state["roadmap"]
    topics = []
    for sub in roadmap.get("subtopics", []):
        for t in sub.get("topics", []):
            topics.append(t)

    def fetch_yt(t):
        try:
            q = f"{t.get('name', '')} tutorial"
            t["Links"] = search_best_youtube_video(q)
        except Exception:
            t["Links"] = "focus on articles"

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
        list(executor.map(fetch_yt, topics))

    return {"roadmap": roadmap}

def fast_article_node(state: SubjectState):
    roadmap = state["roadmap"]
    pairs = []
    for sub in roadmap.get("subtopics", []):
        for t in sub.get("topics", []):
            pairs.append((t, sub.get("subtopic_name", "")))

    def fetch_art(pair):
        t, sub_name = pair
        try:
            q = f"{t.get('name', '')} {sub_name}".strip()
            t["articles"] = search_articles(q, max_results=2)
        except Exception:
            t["articles"] = []

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
        list(executor.map(fetch_art, pairs))

    return {"roadmap": roadmap}

# ==========================================
# WORKFLOW COMPILATION
# ==========================================

def build_workflow():
    graph = StateGraph(SubjectState)
    graph.add_node("roadmap", roadmapnode)
    graph.add_node("youtube", fast_youtube_node)
    graph.add_node("article", fast_article_node)
    graph.add_node("flashcards", flashcardnode)
    graph.add_node("quiz", quiznode)

    graph.add_edge(START, "roadmap")
    graph.add_edge("roadmap", "youtube")
    graph.add_edge("youtube", "article")
    graph.add_edge("article", "flashcards")
    graph.add_edge("flashcards", "quiz")
    graph.add_edge("quiz", END)

    return graph.compile()


def generate_focused_quiz(
    topic: str,
    subtopic_name: str,
    previous_score: str | None = None,
    knowledge_level: str | None = None,
    goal: str | None = None,
) -> dict[str, Any]:
    """Generate a targeted 5-question MCQ quiz for a specific subtopic/concept."""
    dynamic_prompt = """You are an expert quiz generator.
Generate a focused 5-question multiple-choice quiz specifically testing the given subtopic within the broader subject.
For each question:
- Provide the question text.
- Provide 4 options.
- Specify the exact correct answer (must match one of the options).
- Provide a short explanation of why the answer is correct."""

    if previous_score:
        dynamic_prompt += f"\n\nContext: The user scored {previous_score} on their previous quiz. "
        dynamic_prompt += "If under 50%, focus on foundational concepts. If over 80%, generate advanced, challenging questions."
    if knowledge_level:
        dynamic_prompt += f"\n- Learner level: {knowledge_level}."
    if goal:
        dynamic_prompt += f"\n- Learner goal: {goal}."

    sysquery = SystemMessage(content=dynamic_prompt)
    humquery = HumanMessage(content=f"Subject: {topic}\nSubtopic to test: {subtopic_name}")
    response = invoke_structured_with_retry(FocusedQuiz, [sysquery, humquery])
    return response.model_dump()


def extract_syllabus_text(file_name: str, file_content_base64: str) -> str:
    """Extract plain text from uploaded TXT, DOCX, or PDF bytes encoded as base64."""
    raw_bytes = base64.b64decode(file_content_base64)
    ext = Path(file_name or "").suffix.lower()

    if ext in (".txt", ".md", ".csv", ""):
        for enc in ("utf-8", "utf-16", "latin-1"):
            try:
                return raw_bytes.decode(enc).strip()
            except UnicodeDecodeError:
                continue
        raise ValueError("Unable to decode text file.")

    if ext == ".docx":
        try:
            with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
                xml_bytes = zf.read("word/document.xml")
            root = ET.fromstring(xml_bytes)
            paragraphs = []
            for p in root.iter():
                if p.tag.endswith("}p"):
                    texts = [t.text for t in p.iter() if t.tag.endswith("}t") and t.text]
                    if texts:
                        paragraphs.append("".join(texts))
            return "\n".join(paragraphs).strip()
        except Exception as e:
            raise ValueError(f"Failed to parse DOCX file: {e}") from e

    if ext == ".pdf":
        # 1. Try pypdf if installed
        try:
            from pypdf import PdfReader
            reader = PdfReader(io.BytesIO(raw_bytes))
            pages = [page.extract_text() or "" for page in reader.pages]
            text = "\n".join(pages).strip()
            if text:
                return text
        except ImportError:
            pass
        except Exception as e:
            raise ValueError(f"Failed to parse PDF file: {e}") from e

        # 2. Cross-platform fallback to poppler pdftotext CLI if available
        try:
            with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
                tmp.write(raw_bytes)
                tmp_path = tmp.name
            try:
                res = subprocess.run(
                    ["pdftotext", tmp_path, "-"],
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                if res.returncode == 0 and res.stdout.strip():
                    return res.stdout.strip()
            finally:
                if os.path.exists(tmp_path):
                    os.remove(tmp_path)
        except FileNotFoundError:
            raise ValueError("PDF parsing requires 'pypdf'. Install it with: pip install pypdf")
        except Exception as e:
            raise ValueError(f"Failed to extract PDF text: {e}") from e

        raise ValueError("Could not extract readable text from the PDF file.")

    raise ValueError(f"Unsupported syllabus file type: {ext or 'unknown'}")

