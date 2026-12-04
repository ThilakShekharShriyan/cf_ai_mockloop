# Mockloop: a voice mock interviewer that remembers your weak spots

Mockloop runs a **spoken mock interview about your own projects**, grades it, and **remembers which topics you're weak on**. The next session, and a daily drill, target those topics first.

I built it because I prepare for interviews in notes, but interviews are spoken. You add your GitHub repos, pick a role and focus, and answer out loud. A Llama 3.3 interviewer asks one question at a time, pushes back on vague answers, and speaks in an ElevenLabs voice. When you end the session, a Cloudflare Workflow grades the transcript, updates your topic scores and builds your next drill.

> **Live demo: https://cf-ai-mockloop.thilakshekharshriyan.workers.dev**

## How it meets the assignment

| Requirement                   | Implementation                                                                                                                                                                                                                                                                                                                            |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **LLM**                       | **Llama 3.3 70B** on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`). It plays the interviewer (streamed), summarises READMEs into project briefs, grades transcripts into JSON scorecards, and writes drills.                                                                                                                    |
| **Workflow / coordination**   | **Cloudflare Workflows**: `GradeSessionWorkflow` has three durable steps with retries: _grade transcript → build next drill → save to agent memory_. It reports progress back to the agent live. The **Agents SDK scheduler** runs a cron job for the daily drill. A **Worker** routes requests to the voice APIs and the agents.         |
| **User input (voice + chat)** | Push-to-talk (button or hold **Space**). **ElevenLabs Scribe** handles speech-to-text and **ElevenLabs Flash** speaks the interviewer's replies. Without a key it falls back to **Whisper on Workers AI** for STT and the browser's voice for TTS. You can also type. The UI is React, served as Worker static assets.                    |
| **Memory / state**            | One **Durable Object** (`InterviewAgent`, which extends `AIChatAgent`) per user, backed by SQLite. It stores the chat transcript, target role, job description, project briefs, per-topic scores (a moving average across sessions), session history, the latest scorecard and the drill. State syncs live to the browser over WebSocket. |

## Architecture

```
 Browser (React)                         Cloudflare
 ───────────────                         ──────────────────────────────────────────────────────
  mic ──audio──▶  POST /api/stt  ───▶  Worker ──▶ ElevenLabs Scribe  (fallback: Workers AI Whisper)
  speaker ◀─mp3── POST /api/tts  ───▶  Worker ──▶ ElevenLabs Flash   (fallback: browser speechSynthesis)
                                              └─▶ per-user daily voice budget (checked in the agent)
  chat + state ◀══ WebSocket ══▶  InterviewAgent  (Durable Object, one per browser, SQLite state)
                                     │  onChatMessage → Llama 3.3 (streamed)
                                     │  @callable addProject → GitHub README → Llama 3.3 brief
                                     │  @callable endSession ─────────────┐
                                     │  schedule("0 h * * *") dailyDrill  │
                                     ▼                                    ▼
                               state: topics, sessions,       GradeSessionWorkflow (Workflows)
                               scorecard, drill, projects ◀──  1. grade transcript   (Llama 3.3 → JSON)
                                                    applyScorecard 2. build next drill (weakest topics)
                                                    (idempotent)   3. save to agent memory
```

## Try it

### Option A: the deployed link

1. Open the live demo.
2. Paste a public GitHub repo URL under **Your projects** (for example this repo).
3. Click **Start interview**. Answer with the mic button, or hold **Space** while you talk.
4. After a few answers, click **End & grade**. The right-hand panel shows the Workflow running, then your scorecard, topic memory and next drill.
5. Reload the page: your memory is still there. Your next interview opens on your weakest topic.

Each browser gets its own agent through an id saved in `localStorage`, so your data stays separate from other visitors'.

### Option B: run locally

Requirements: Node 20+ and a Cloudflare account (free plan is fine). Workers AI has no local simulator, so `wrangler login` is required even for local dev.

```bash
git clone https://github.com/ThilakShekharShriyan/cf_ai_mockloop.git
cd cf_ai_mockloop
npm install
npx wrangler login

# Optional: real voices. Without this, STT uses Whisper on Workers AI and TTS uses the browser.
cp .dev.vars.example .dev.vars   # then put your ElevenLabs key in it

npm run dev                       # http://localhost:5173
```

### Deploy

```bash
npx wrangler secret put ELEVENLABS_API_KEY     # optional
npx wrangler secret put ELEVENLABS_VOICE_ID    # optional
npm run deploy
```

## Code map

| File             | What's in it                                                                                                                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server.ts`  | `InterviewAgent` (Durable Object: chat, memory, RPC methods, cron drill, voice budget), `GradeSessionWorkflow` (Workflow), `/api/stt` and `/api/tts` voice routes, and the Worker entry point |
| `src/app.tsx`    | React UI: push-to-talk recorder, interviewer voice playback, profile/projects/drill/memory panels, live Workflow progress                                                                     |
| `wrangler.jsonc` | AI binding, Durable Object, Workflow binding, static assets (`/api/*` and `/agents/*` go to the Worker first)                                                                                 |
| `PROMPTS.md`     | AI-assisted development prompts and every runtime prompt sent to Llama 3.3                                                                                                                    |

## Design notes

- **No tool calling on the critical path.** Llama 3.3's tool calls are less reliable than plain generation. The interviewer only produces text. Ending a session is an explicit RPC (`endSession`), and the Workflow parses the grader's output as JSON, retrying with backoff if it fails.
- **Stable memory.** The grader may only tag answers with a fixed list of topics (plus `project:<name>`). Scores are a moving average (`0.6·old + 0.4·new`), so one bad answer doesn't wipe out your progress.
- **Idempotent workflow writes.** `applyScorecard` is keyed by session id, so a retried step can't count a session twice.
- **Voice-first prompting.** Replies are capped at about 70 words, with no markdown and one question per turn, because they're spoken aloud.
- **Public-demo safety.** ElevenLabs is capped per request (600 characters of TTS, about 4 minutes of audio for STT), per user per day (20k TTS characters), and **site-wide** per day (100k TTS characters and 400 STT requests). The site-wide counter lives in a single Durable Object, so it holds even if someone fakes user ids. Past any cap the app switches to Whisper on Workers AI and the browser's voice, so the demo keeps working.

## Built with

Cloudflare Workers · Durable Objects · Workflows · Workers AI (Llama 3.3, Whisper) · Agents SDK (`agents`, `@cloudflare/ai-chat`) · ElevenLabs · React + Vite + Tailwind
