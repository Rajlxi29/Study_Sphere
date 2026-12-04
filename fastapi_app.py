import os
import json
import hashlib
import redis
from pathlib import Path
from contextlib import asynccontextmanager
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from ai_engine import (
    build_workflow,
    generate_focused_quiz,
    extract_syllabus_text,
    _is_transient_or_unavailable_model_error,
)

project_root = Path(__file__).resolve().parent

# In-memory warm storage
workflow = None

# Initialize Redis client with configurable host/port and short timeouts for cross-platform reliability
REDIS_HOST = os.getenv("REDIS_HOST", "localhost")
REDIS_PORT = int(os.getenv("REDIS_PORT", 6379))
REDIS_DB = int(os.getenv("REDIS_DB", 0))
redis_client = redis.Redis(
    host=REDIS_HOST,
    port=REDIS_PORT,
    db=REDIS_DB,
    decode_responses=True,
    socket_connect_timeout=0.5,
    socket_timeout=1.0,
)

@asynccontextmanager
async def lifespan(app: FastAPI):
    # Initialize and pre-warm model on startup
    global workflow
    print("[INFO] Pre-loading models, prompts, and pipeline into memory...")
    workflow = build_workflow()
    print("[OK] Model and LangGraph workflow are compiled and running hot in FastAPI memory!")
    yield

app = FastAPI(
    title="LearnXYZ Persistent Roadmap & Quiz Engine",
    version="2.0.0",
    description="Always-running LangGraph model pipeline",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

class GenerateRequest(BaseModel):
    topic: str
    previous_score: str | None = None
    knowledge_level: str | None = None
    goal: str | None = None
    syllabus_text: str | None = None
    file_name: str | None = None
    file_content_base64: str | None = None

class QuizRequest(BaseModel):
    topic: str
    subtopic_name: str
    previous_score: str | None = None
    knowledge_level: str | None = None
    goal: str | None = None

@app.get("/health")
def health_check():
    try:
        redis_ping = redis_client.ping()
    except Exception:
        redis_ping = False
        
    return {
        "status": "ok",
        "service": "LearnXYZ FastAPI Persistent Model Engine",
        "model_loaded": workflow is not None,
        "redis_connected": redis_ping,
    }

@app.post("/generate")
def generate_roadmap_and_quiz(req: GenerateRequest):
    global workflow

    if not req.topic or not req.topic.strip():
        raise HTTPException(status_code=400, detail="Topic must not be empty.")

    clean_topic = req.topic.strip()
    syllabus_text = req.syllabus_text
    if not syllabus_text and req.file_content_base64:
        try:
            syllabus_text = extract_syllabus_text(req.file_name or "", req.file_content_base64)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))

    score_suffix = f":{req.previous_score}" if req.previous_score else ""
    kl_suffix = f":{req.knowledge_level}" if req.knowledge_level else ""
    goal_suffix = f":{req.goal}" if req.goal else ""
    syl_suffix = (
        f":{hashlib.sha256(syllabus_text.encode('utf-8')).hexdigest()[:12]}"
        if syllabus_text
        else ""
    )
    cache_key = f"learnxyz:roadmap:{clean_topic.lower()}{score_suffix}{kl_suffix}{goal_suffix}{syl_suffix}"

    # Redis cache check
    try:
        cached_result = redis_client.get(cache_key)
        if cached_result:
            print(f"[CACHE] Returning '{clean_topic}' instantly from Redis cache!")
            return json.loads(cached_result)
    except Exception as e:
        print(f"[WARNING] Redis cache get error: {e}")

    if workflow is None:
        workflow = build_workflow()

    try:
        print(f"[MODEL] Running warm LangGraph model for new topic: '{clean_topic}'...")
        final_state = workflow.invoke({
            "topic": clean_topic,
            "previous_score": req.previous_score,
            "knowledge_level": req.knowledge_level,
            "goal": req.goal,
            "syllabus_text": syllabus_text,
        })

        roadmap = final_state.get("roadmap")
        quiz = final_state.get("quiz")
        flashcards = final_state.get("flashcards")

        if not roadmap:
            raise HTTPException(
                status_code=500, detail="Model pipeline returned empty roadmap."
            )

        result = {
            "success": True,
            "roadmap": roadmap,
            "quiz": quiz,
            "flashcards": flashcards,
        }

        # Cache in Redis
        try:
            redis_client.setex(cache_key, 86400, json.dumps(result))
            print(f"[DONE] Finished generating '{clean_topic}'! Stored in Redis.")
        except Exception as e:
            print(f"[WARNING] Redis cache set error: {e}")
            
        return result

    except HTTPException:
        raise
    except Exception as e:
        print(f"[ERROR] Generation error: {e}")
        is_transient, _ = _is_transient_or_unavailable_model_error(e)
        if is_transient:
            raise HTTPException(
                status_code=503,
                detail="Gemini AI service is temporarily experiencing high demand. Please retry in a few seconds.",
            )
        raise HTTPException(
            status_code=500, detail=f"Model execution error: {str(e)}"
        )

@app.post("/generate-quiz")
def generate_subtopic_quiz(req: QuizRequest):
    if not req.topic.strip() or not req.subtopic_name.strip():
        raise HTTPException(status_code=400, detail="topic and subtopic_name are required.")

    clean_topic = req.topic.strip()
    clean_sub = req.subtopic_name.strip()
    score_suffix = f":{req.previous_score}" if req.previous_score else ""
    kl_suffix = f":{req.knowledge_level}" if req.knowledge_level else ""
    cache_key = f"learnxyz:quiz:{clean_topic.lower()}:{clean_sub.lower()}{score_suffix}{kl_suffix}"

    try:
        cached = redis_client.get(cache_key)
        if cached:
            print(f"[CACHE] Returning quiz for '{clean_sub}' from Redis cache!")
            return json.loads(cached)
    except Exception as e:
        print(f"[WARNING] Redis quiz cache get error: {e}")

    try:
        quiz_data = generate_focused_quiz(
            topic=clean_topic,
            subtopic_name=clean_sub,
            previous_score=req.previous_score,
            knowledge_level=req.knowledge_level,
            goal=req.goal,
        )
        result = {"success": True, "quiz": quiz_data}
        try:
            redis_client.setex(cache_key, 86400, json.dumps(result))
        except Exception as e:
            print(f"[WARNING] Redis quiz cache set error: {e}")
        return result
    except HTTPException:
        raise
    except Exception as e:
        print(f"[ERROR] Subtopic quiz generation error: {e}")
        is_transient, _ = _is_transient_or_unavailable_model_error(e)
        if is_transient:
            raise HTTPException(
                status_code=503,
                detail="Gemini AI service is temporarily experiencing high demand. Please retry in a few seconds.",
            )
        raise HTTPException(status_code=500, detail=f"Quiz generation error: {str(e)}")

if __name__ == "__main__":
    import uvicorn
    host = os.getenv("FASTAPI_HOST", "127.0.0.1")
    port = int(os.getenv("FASTAPI_PORT", 8000))
    print(f"Starting persistent FastAPI model server on http://{host}:{port}...")
    uvicorn.run("fastapi_app:app", host=host, port=port, reload=False)
