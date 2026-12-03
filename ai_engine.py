import os
import io
import time
import base64
import hashlib
import zipfile
import subprocess
import tempfile
import threading
import xml.etree.ElementTree as ET
import concurrent.futures
from typing import TypedDict, List, Literal, Any
from dotenv import load_dotenv
from pathlib import Path

import requests
from langchain.messages import SystemMessage, HumanMessage
from langchain_google_genai import ChatGoogleGenerativeAI
from langgraph.graph import StateGraph, START, END
from pydantic import BaseModel
from tavily import TavilyClient

# Load environment variables
project_root = Path(__file__).resolve().parent
load_dotenv(project_root / ".env")
load_dotenv(project_root / "Backend" / ".env")

# Initialize Clients safely (lazy fallback if API keys are missing)
PRIMARY_GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite").strip() or "gemini-3.5-flash-lite"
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
        temperature=0,
        timeout=90,
        max_retries=0,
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
_yt_thread_local = threading.local()
if not YOUTUBE_API_KEY:
    print("[WARNING] YOUTUBE_API_KEY is not set. YouTube search will return fallback links.")

def _get_yt_session() -> requests.Session:
    """Return a thread-local requests.Session so concurrent searches never share an SSL socket."""
    session = getattr(_yt_thread_local, "session", None)
    if session is None:
        session = requests.Session()
        _yt_thread_local.session = session
    return session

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
        timeout=90,
        max_retries=0,
    )
    _model_cache[target] = instance
    if target == PRIMARY_GEMINI_MODEL and model is None:
        model = instance
    return instance


def _is_transient_or_unavailable_model_error(err: Exception) -> tuple[bool, bool]:
    """Return (is_transient_503_429_timeout, is_model_not_found)."""
    msg = str(err).lower()
    is_transient = any(
        tok in msg
        for tok in (
            "503",
            "504",
            "unavailable",
            "deadline_exceeded",
            "high demand",
            "overloaded",
            "timed out",
            "timeout",
            "429",
            "resource_exhausted",
            "quota",
            "rate limit",
        )
    )
    is_not_found = any(tok in msg for tok in ("404", "not_found", "not found", "is not supported"))
    return is_transient, is_not_found


def invoke_structured_with_retry(schema, messages, max_retries: int = 2):
    """Invoke structured output LLM with exponential backoff on 503/429/timeout and model fallbacks."""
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
                print(f"[MODEL] Trying {model_name} (attempt {attempt + 1}/{max_retries + 1})...")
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

class Flashcard(BaseModel):
    front: str
    back: str

class FlashcardDeck(BaseModel):
    cards: List[Flashcard]

class LearningBundle(BaseModel):
    roadmap: MindMap
    quiz: Quiz
    flashcards: FlashcardDeck

# ==========================================
# PROMPTS
# ==========================================

bundle_prompt = """You are an expert learning-roadmap, quiz, and flashcard generator.
Generate a complete learning bundle (roadmap, quiz, and flashcards) for the topic provided by the user in a single structured JSON response.

1. ROADMAP:
   - Identify 4-6 major subtopics in a logical foundational-to-advanced learning sequence.
   - For each subtopic: provide `subtopic_name`, `difficulty` ("Low", "Medium", or "High"), a concise `definition`, and 2-3 essential `topics`.
   - For each topic inside a subtopic: provide a concise `name`, `definition`, `difficulty` ("Low", "Medium", or "High"), and set `Links` to "" and `articles` to [] (external search populates these afterward).
   - Avoid duplicate topics; include prerequisites before dependent topics.

2. QUIZ:
   - Generate 5 general multiple-choice questions for the overall topic in `questions`.
   - Additionally, in `subtopic_quizzes`, generate 3 specific questions for EACH subtopic in the roadmap (use the exact `subtopic_name`).
   - Each question must have `question`, 4 `options`, `correct_answer` (matching one of the options exactly), and a short `explanation`.

3. FLASHCARDS:
   - Generate 10 high-yield flashcards covering key concepts, definitions, and facts.
   - Each card must have a concise `front` (question/term) and clear `back` (answer/definition)."""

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
    if not YOUTUBE_API_KEY:
        return "focus on articles"
    try:
        resp = _get_yt_session().get(
            "https://www.googleapis.com/youtube/v3/search",
            params={
                "q": query,
                "part": "snippet",
                "type": "video",
                "maxResults": 1,
                "relevanceLanguage": "en",
                "safeSearch": "strict",
                "order": "relevance",
                "key": YOUTUBE_API_KEY,
            },
            timeout=15,
        )
        resp.raise_for_status()
        items = resp.json().get("items", [])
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

def generate_bundle_node(state: SubjectState):
    """Generate roadmap, quiz, and flashcards in a single LLM call (3x fewer API requests)."""
    dynamic_prompt = bundle_prompt

    k_level = state.get("knowledge_level")
    goal = state.get("goal")
    prev_score_str = state.get("previous_score")
    syllabus_text = state.get("syllabus_text")

    if k_level or goal or prev_score_str or syllabus_text:
        dynamic_prompt += "\n\nAdditional Context:\n"
        if k_level:
            dynamic_prompt += f"- The user's current knowledge level is: {k_level}. Tailor the depth of the roadmap accordingly.\n"
        if goal:
            dynamic_prompt += f"- The user's learning goal is: {goal}. Focus the topics to specifically help them achieve this goal.\n"
        if prev_score_str:
            dynamic_prompt += (
                f"- The user scored {prev_score_str} on their previous quiz for this topic. "
                "If under 50%, make the quiz foundational; if over 80%, make the quiz advanced.\n"
            )
        if syllabus_text:
            trimmed = syllabus_text.strip()[:12000]
            dynamic_prompt += (
                "- Use the following uploaded syllabus content as the primary curriculum outline "
                "(preserve its units, topics, and logical sequence):\n"
                f"---\n{trimmed}\n---\n"
            )

    query = [SystemMessage(content=dynamic_prompt), HumanMessage(content=state["topic"])]
    bundle = invoke_structured_with_retry(LearningBundle, query).model_dump()
    return {
        "roadmap": bundle["roadmap"],
        "quiz": bundle["quiz"],
        "flashcards": bundle["flashcards"],
    }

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
    graph.add_node("generate_bundle", generate_bundle_node)
    graph.add_node("youtube", fast_youtube_node)
    graph.add_node("article", fast_article_node)

    graph.add_edge(START, "generate_bundle")
    graph.add_edge("generate_bundle", "youtube")
    graph.add_edge("youtube", "article")
    graph.add_edge("article", END)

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

