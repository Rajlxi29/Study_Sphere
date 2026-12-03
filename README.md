# LearnXYZ

LearnXYZ is an AI-powered learning platform that turns any topic or syllabus document into a structured, interactive learning roadmap with curated YouTube videos, web articles, flashcards, and progressive quizzes.

---

## Key Features

- **AI-Generated Learning Roadmaps**: Breaks any topic or uploaded syllabus (`PDF`, `DOCX`, `TXT`) into a logical progression of milestones, subtopics, and core concepts with difficulty levels (`Low`, `Medium`, `High`) and definitions.
- **Interactive Mindmap & Timeline Views**: Visualizes roadmaps using `@xyflow/react` with **Vertical Tree** and **Horizontal Pipeline** layouts, expand/collapse controls, status filtering, minimap, and a **Timeline List** view.
- **Automated Resource Curation**: Parallelized fetching of YouTube tutorials (YouTube Data API v3) and educational articles (Tavily Search API).
- **Topic, Subtopic & Progressive Quizzes**: Generates a general mastery quiz, per-section quizzes, and on-demand subtopic quizzes (`/generate-quiz`), scaling difficulty using the learner's previous quiz scores, knowledge level, and goal.
- **Spaced Repetition Flashcards**: Generates 10 high-yield Q&A flashcards per roadmap, persisted in MongoDB and served in an interactive flip-card study deck (`/flashcards/:id`).
- **Distributed Redis Caching**: FastAPI caches generated roadmaps and focused quizzes in Redis (24-hour TTL) with short connection timeouts for graceful fallback if Redis is offline.
- **Auth, Stats & Progress Tracking**: Email/password JWT auth and Google OAuth (`@react-oauth/google`), profile editing, daily streaks, badges, quiz history, and per-topic progress persisted in MongoDB.

---

## Architecture

LearnXYZ consists of three services plus MongoDB and Redis:

```text
Frontend (React 19 + Vite + @xyflow/react)
   │  REST API (/api/auth, /api/roadmaps)
   ▼
Backend (Node.js + Express 5 + Mongoose) ──► MongoDB
   │  HTTP POST /generate & /generate-quiz
   ▼
AI Engine (Python + FastAPI + LangGraph) ──► Redis (Port 6379 cache)
   │
   ├── Gemini LLM (Roadmap, Flashcards, Quizzes)
   ├── YouTube Data API v3 (Video links)
   └── Tavily API (Educational articles)
```

### Project Structure

```text
LearnXYZ/
├── ai_engine.py                  # LangGraph workflow, Pydantic schemas, syllabus parser, LLM & search nodes
├── fastapi_app.py                # FastAPI server with Redis caching (/generate, /generate-quiz, /health)
├── docker-compose.yml            # Redis service container (port 6379, AOF persistence)
├── requirement.txt               # Python dependencies
├── tests/
│   └── test_ai_engine.py         # Python unit tests (syllabus extraction & health check)
├── Backend/
│   ├── server.js                 # Express API entry point
│   ├── config/db.js              # MongoDB connection
│   ├── controllers/              # authController.js, roadmapController.js
│   ├── middleware/               # JWT protect & optionalAuth
│   ├── model/                    # Mongoose schemas: User, Roadmap, Progress
│   ├── routes/                   # authRoute.js, roadmapRoute.js
│   ├── scripts/run_fastapi.js    # Cross-platform Python launcher (Linux/macOS/Windows)
│   ├── utils/roadmapFormatter.js # Roadmap/quiz/flashcard formatting & resolution helpers
│   └── test/roadmapHelpers.test.js # Node test suite
└── Frontend/
    ├── src/api/axios.js          # Axios instance with JWT interceptor
    ├── src/context/AppContext.jsx# Global auth, roadmap, syllabus & progress state
    ├── src/components/roadmap/   # React Flow custom nodes & canvas (RoadmapFlow)
    └── src/pages/                # Landing, Auth, Dashboard, UploadSyllabus, RoadmapView, TopicDetail, QuizPage, FlashcardsPage, Profile
```

---

## LangGraph Workflow

```text
START
  ↓
roadmap (Roadmap Node: generates structured MindMap tailored to syllabus text, knowledge_level & goal)
  ↓
youtube (Fast YouTube Node: parallel ThreadPoolExecutor search for tutorial videos)
  ↓
article (Fast Article Node: parallel ThreadPoolExecutor search via Tavily)
  ↓
flashcards (Flashcard Node: generates 10 high-yield SRS Q&A flashcards)
  ↓
quiz (Quiz Node: generates 5 general questions + 3 questions per section, scaled by previous_score)
  ↓
END
```

---

## Development Status

| Component | Status | Notes |
| --- | --- | --- |
| User auth (JWT + Google OAuth) | Completed | Login, signup (with role & interests), Google OAuth, profile edit |
| Topic & syllabus upload generation | Completed | Extracts text from TXT, DOCX, and PDF; supports knowledge level & goal |
| Interactive React Flow roadmap UI | Completed | Vertical/horizontal layouts, filters, minimap, list view |
| Parallel YouTube & article curation | Completed | YouTube v3 + Tavily search with graceful missing-key fallbacks |
| Redis distributed caching | Completed | Configurable host/port, 1s socket timeout, 24h TTL |
| Topic, subtopic & progressive quizzes | Completed | Section quizzes + on-demand `/generate-quiz` + accurate scoring |
| Flashcards (SRS deck) | Completed | Stored in MongoDB, `GET /api/roadmaps/:id/flashcards`, interactive UI |
| User streaks, badges & dashboard stats | Completed | Persisted in MongoDB `User` & `Progress` schemas |
| Unit tests & cross-platform launcher | Completed | `Backend` (`node --test`), Python (`unittest`), `run_fastapi.js` |

---

## Getting Started (Fedora / Linux & Windows)

### Prerequisites

- **Node.js** (v18+ recommended)
- **Python** (3.10+)
- **MongoDB** (local or MongoDB Atlas)
- **Redis** (via Docker, WSL/Memurai on Windows, or local package on Linux, port `6379`)

### 1. Configure Environment Variables

Create `.env` (or `Backend/.env`) for the AI Engine and Express Backend:

```env
# AI Engine
GEMINI_API_KEY=your_gemini_api_key
GEMINI_MODEL=gemini-3.6-flash           # Optional primary model
GEMINI_FALLBACK_MODELS=gemini-2.5-flash,gemini-2.5-flash-lite  # Optional 503/429 fallbacks
TAVILY_API_KEY=your_tavily_api_key     # Optional (returns empty articles if omitted)
YOUTUBE_API_KEY=your_youtube_api_key   # Optional (returns fallback if omitted)
FASTAPI_HOST=127.0.0.1
FASTAPI_PORT=8000
REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_DB=0

# Express Backend
PORT=5000
MONGO_URI=your_mongodb_connection_string
JWT_SECRET=your_jwt_secret
FASTAPI_URL=http://127.0.0.1:8000
```

Create `Frontend/.env` for the React app:

```env
VITE_API_URL=http://localhost:5000/api
VITE_GOOGLE_CLIENT_ID=your_google_oauth_client_id
```

### 2. Install Dependencies

**Fedora / Linux:**
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirement.txt

cd Backend && npm install
cd ../Frontend && npm install
```

**Windows (PowerShell):**
```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirement.txt

cd Backend; npm install
cd ..\Frontend; npm install
```

### 3. Start Services

1. **Start Redis** (using Docker Compose from the project root):
   ```bash
   docker compose up -d
   ```

2. **Start the AI Engine (FastAPI)** *(automatically detects `.venv` on both Linux and Windows)*:
   ```bash
   cd Backend
   npm run fastapi
   ```
   *(Verify via `http://127.0.0.1:8000/health`.)*

3. **Start the Express Backend**:
   ```bash
   cd Backend
   npm run dev
   ```

4. **Start the React Frontend**:
   ```bash
   cd Frontend
   npm run dev
   ```

---

## Running Tests & Checks

```bash
# Backend unit tests
cd Backend && npm test

# Python unit tests (Linux/Fedora: .venv/bin/python, Windows: .venv\Scripts\python.exe)
.venv/bin/python -m unittest discover -s tests -v

# Frontend lint & build
cd Frontend && npm run lint && npm run build
```
