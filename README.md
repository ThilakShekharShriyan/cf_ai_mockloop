# Mockloop: a voice mock interviewer that remembers your weak spots

Mockloop runs a **spoken mock interview about your own projects**, grades it, and **remembers which topics you're weak on**. The next session, and a daily drill, target those topics first.

I built it because I prepare for interviews in notes, but interviews are spoken. You add your GitHub repos, pick a role and focus, and answer out loud. A Llama 3.3 interviewer asks one question at a time, pushes back on vague answers, and speaks in an ElevenLabs voice. When you end the session, a Cloudflare Workflow grades every answer, writes a feedback report (score, rubric, a fix per answer, a stronger version of your weakest answer), updates your topic scores and builds your next drill.

> **Live demo: https://cf-ai-mockloop.thilakshekharshriyan.workers.dev**

## How it meets the assignment

| Requirement                   | Implementation                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **LLM**                       | **Llama 3.3 70B** on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`). It plays the interviewer (streamed), turns READMEs into project briefs, grades each answer and writes the session report (JSON mode), and writes drills.                                                                                                                                                             |
| **Workflow / coordination**   | **Cloudflare Workflows**: `GradeSessionWorkflow` runs durable steps with retries: _score answer 1..N (one step per answer, in parallel) → summarize session → plan next drill → save to agent memory_. It reports progress to the agent, which the UI shows live. The **Agents SDK scheduler** runs a cron job for the daily drill. A **Worker** routes requests to the voice APIs and the agents. |
| **User input (voice + chat)** | Push-to-talk (button or hold **Space**). **ElevenLabs Scribe** handles speech-to-text and **ElevenLabs Flash** speaks the interviewer's replies. Without a key it falls back to **Whisper on Workers AI** for STT and the browser's voice for TTS. You can also type. The UI is React, served as Worker static assets.                                                                             |
| **Memory / state**            | One **Durable Object** (`InterviewAgent`, which extends `AIChatAgent`) per user, backed by SQLite. It stores the chat transcript, target role, job description, project briefs, per-topic scores (a moving average across sessions), the last 25 sessions with their full reports, and the drill. State syncs live to the browser over WebSocket.                                                  |

## Architecture

```
 Browser (React)                          Cloudflare
 ───────────────                          ───────────────────────────────────────────────────────
  mic ──audio──▶  POST /api/stt  ───▶  Worker ──▶ ElevenLabs Scribe  (fallback: Workers AI Whisper)
  speaker ◀─mp3── POST /api/tts  ───▶  Worker ──▶ ElevenLabs Flash   (fallback: browser speechSynthesis)
                                          └─▶ daily voice budgets (per user + one site-wide Durable Object)
  chat + state ◀══ WebSocket ══▶  InterviewAgent  (Durable Object, one per browser, SQLite state)
                                     │  onChatMessage → Llama 3.3 (streamed)
                                     │  @callable addProjects → README → Llama 3.3 brief
                                     │  @callable endSession ───────────────┐
                                     │  cron schedule → runScheduledDrill   │
                                     ▼                                      ▼
                         state: projects, topics,        GradeSessionWorkflow (Workflows)
                         sessions + reports, drill ◀──     1. score answer 1..N  (Llama 3.3, JSON mode, parallel)
                                     applyScorecard        2. summarize session  (rubric, fixes, better answer)
                                     (idempotent)          3. plan next drill    (weakest topics, optional)
                                                           4. save to agent memory
```

## Try it

### Option A: the deployed link

1. Open the live demo.
2. Under **Your projects**, enter a GitHub username, click **Load**, tick a few repos and add them. Or switch to **Paste** and paste a repo URL or a short description.
3. Pick a role and focus, then click **Start interview**. Answer with the mic button, hold **Space** while you talk, or type.
4. After at least two answers, click **End & get feedback**. The **Report** tab shows each Workflow step live, then your report. The right-hand panel updates your topic memory and next drill.
5. Click **Retry weakest question** to practise again; the **History** tab shows your score trend.
6. Reload the page: your memory is still there. Your next interview opens on your weakest topic.

Each browser gets its own agent through an id saved in `localStorage`, so your data stays separate from other visitors'.

### Option B: run locally

Requirements: Node 22+ and a Cloudflare account (free plan is fine). Workers AI has no local simulator, so `wrangler login` is required even for local dev.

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

| File             | What's in it                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/server.ts`  | `InterviewAgent` (Durable Object: chat, memory, RPC methods, cron drill, voice budget), `GradeSessionWorkflow` (Workflow), `/api/stt` and `/api/tts`, Worker entry |
| `src/app.tsx`    | React UI: push-to-talk recorder, interviewer voice, setup/projects/drill/memory panels, live grading progress, report and history                                  |
| `src/shared.ts`  | Types and constants shared by the Worker and the UI (state shape, scorecard, limits)                                                                               |
| `wrangler.jsonc` | AI binding, Durable Object, Workflow binding, static assets (`/api/*` and `/agents/*` go to the Worker first)                                                      |
| `PROMPTS.md`     | AI-assisted development prompts and every runtime prompt sent to Llama 3.3                                                                                         |

## Design notes

- **No tool calling on the critical path.** Llama 3.3's tool calls are less reliable than plain generation. The interviewer only produces text. Ending a session is an explicit RPC (`endSession`). Grading uses Workers AI JSON mode, one small call per answer, each in its own retried Workflow step, so one bad generation never fails the whole report.
- **Stable memory.** The grader may only tag answers with a fixed list of topics (plus `project:<name>`). The overall score is computed, not generated (60% answers, 40% rubric). Topic scores are a moving average (`0.6·old + 0.4·new`), so one bad answer doesn't wipe out your progress.
- **Idempotent workflow writes.** The session id comes from the transcript and `applyScorecard` is keyed by it, so a double click, a retried step or **Retry grading** can't count a session twice.
- **Server-owned state.** Browsers see the agent's state live but can't write it; every change goes through a validated `@callable` method.
- **Voice-first prompting.** Replies are capped at about 70 words, with no markdown and one question per turn, because they're spoken aloud.
- **Public-demo safety.** ElevenLabs is capped per request (600 characters of TTS; recordings stop at 3.5 minutes and uploads over 2 MB are rejected), per user per day (20k TTS characters), and **site-wide** per day (100k TTS characters and 150 MB of audio, about 10 hours). The site-wide counter lives in a single Durable Object, so it holds even if someone fakes user ids. Past any cap the app switches to Whisper on Workers AI and the browser's voice, so the demo keeps working.

## Built with

Cloudflare Workers · Durable Objects · Workflows · Workers AI (Llama 3.3, Whisper) · Agents SDK (`agents`, `@cloudflare/ai-chat`) · ElevenLabs · React + Vite + Tailwind
