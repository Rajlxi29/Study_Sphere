import os
import time
import threading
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

# Initialize Clients
_GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")
_MODEL_FALLBACK_CHAIN = [
   "gemini-3.5-flash-lite"
]

def _make_model(model_name: str) -> ChatGoogleGenerativeAI:
    return ChatGoogleGenerativeAI(
        model=model_name,
        api_key=_GEMINI_API_KEY,
        temperature=0,
        timeout=90,
        max_retries=0,
    )

model = _make_model(_MODEL_FALLBACK_CHAIN[0])

tavily_client = TavilyClient(api_key=os.getenv("TAVILY_API_KEY"))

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

class SubjectState(TypedDict):
    topic: str
    previous_score: str
    knowledge_level: str
    goal: str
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

# ==========================================
# RETRY + FALLBACK HELPER
# ==========================================

def _is_overload_error(e: Exception) -> bool:
    msg = str(e)
    lower = msg.lower()
    return (
        "503" in msg
        or "504" in msg
        or "UNAVAILABLE" in msg
        or "DEADLINE_EXCEEDED" in msg
        or "high demand" in lower
        or "timed out" in lower
        or "timeout" in lower
    )

def _is_skip_immediately_error(e: Exception) -> bool:
    """Quota exhausted (429) or deprecated/missing model (404) — skip to next model immediately."""
    msg = str(e)
    lower = msg.lower()
    return (
        "429" in msg
        or "RESOURCE_EXHAUSTED" in msg
        or "quota" in lower
        or "404" in msg
        or "NOT_FOUND" in msg
    )

def invoke_with_retry(schema_cls, query, retries: int = 1, delay: float = 4.0):
    """
    Invoke a structured-output model across _MODEL_FALLBACK_CHAIN.
    Uses 1 attempt per model by default to conserve free-tier quota and
    fall back immediately on 429/404/503/timeout errors.
    """
    for model_name in _MODEL_FALLBACK_CHAIN:
        chain = _make_model(model_name).with_structured_output(schema_cls)
        for attempt in range(1, retries + 1):
            try:
                print(f"[MODEL] Trying {model_name} (attempt {attempt}/{retries})...")
                return chain.invoke(query)
            except Exception as e:
                if _is_skip_immediately_error(e):
                    print(f"[WARN] {model_name} unavailable ({type(e).__name__}: {e}) — skipping to next model...")
                    break
                elif _is_overload_error(e):
                    if attempt < retries:
                        wait = delay * attempt
                        print(f"[WARN] {model_name} transient error ({type(e).__name__}: {e}) — retrying in {wait:.0f}s...")
                        time.sleep(wait)
                    else:
                        print(f"[WARN] {model_name} still unavailable ({e}), trying next model...")
                else:
                    print(f"[ERROR] Generation error: {e}")
                    raise
    raise RuntimeError("All models in fallback chain are unavailable. Try again later.")

# (struct_model, quiz_struct_model, flashcard_struct_model are now built inside invoke_with_retry per call)

class Question(BaseModel):
    question: str
    options: List[str]
    correct_answer: str
    explanation: str

class Quiz(BaseModel):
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
   - Generate exactly 5 multiple-choice questions by default (or the exact number specified by the user).
   - Each question must have `question`, 4 `options`, `correct_answer` (matching one of the options exactly), and a short `explanation`.

3. FLASHCARDS:
   - Generate 10 high-yield flashcards covering key concepts, definitions, and facts.
   - Each card must have a concise `front` (question/term) and clear `back` (answer/definition)."""

# ==========================================
# SEARCH FUNCTIONS
# ==========================================

def search_articles(query: str, max_results: int = 3) -> List[str]:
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

    if k_level or goal or prev_score_str:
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

    query = [SystemMessage(content=dynamic_prompt), HumanMessage(content=state["topic"])]
    bundle = invoke_with_retry(LearningBundle, query).model_dump()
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

