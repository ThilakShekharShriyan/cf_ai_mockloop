# PROMPTS.md

Mockloop was built with AI-assisted coding: Claude Code (Claude Opus 5.5), running in my terminal with access to my local projects folder and browser. This file has two parts:

1. **Development prompts**: what I typed to the coding assistant, verbatim and in order (typos kept). One Cloudflare account id is redacted.
2. **Runtime prompts**: the prompts the app sends to Llama 3.3 on Workers AI. The source of truth is `src/server.ts`.

---

## 1. Development prompts

### Prompt 1: understand the assignment

> ok i am applying to a job
>
> This is what is in its descripton ,
>
> _(pasted the assignment text: "Optional Assignment … build a type of AI-powered application on Cloudflare … LLM (recommend using Llama 3.3 on Workers AI) … Workflow / coordination (recommend using Workflows, Workers or Durable Objects) … User input via chat or voice (recommend using Pages or Realtime) … Memory or state … AI-assisted coding is encouraged, but you have to submit prompt history.")_
>
> https://agents.cloudflare.com/ , https://developers.cloudflare.com/agents/ , https://dash.cloudflare.com/<account-id>/workers-and-pages/create/workers?method=github-repository you can use my browser understand everything possible, Once you index give me a clear idea of what is expected from me

_What the assistant did:_ read the Agents landing page, the Agents docs and the `cloudflare/agents-starter` template, and looked at how other public `cf_ai_` submissions are laid out. It summarised the four required components and the submission rules (`cf_ai_` repo prefix, `README.md`, `PROMPTS.md`).

### Prompt 2: my own idea or theirs?

> Should i do something create by myself, or what they are saying ?

_What the assistant did:_ recommended keeping Cloudflare's four components and their recommended stack (Workers AI, Durable Objects/Workflows, Pages), with my own idea on top.

### Prompt 3: pick a useful idea from my own projects

> Ok go through all my Project , understand something that is doable , Soemthign that will help me in my day to day life , something with voice ,elevel labs uses as well and tell me , make sure to get a use ful subject

_What the assistant did:_ went through about 70 folders in `~/Projects`. It noticed that a lot of them are job-search tools (resume tailoring, job notifier, apply-for-me), that my Obsidian vault has interview-prep notes, and that three of my projects already call ElevenLabs (Scribe STT and Flash TTS). It proposed **Mockloop**: a voice mock interviewer that knows my real projects and remembers my weak topics.

### Prompt 4: build it

> Ok lets Start building this then , I need this to be done ASAP now.

_What the assistant did:_

- Scaffolded from `cloudflare/agents-starter` (the folder was renamed to `cf_ai_mockloop`, because Worker names can't contain underscores).
- Replaced the demo chat agent with `InterviewAgent` (an `AIChatAgent` Durable Object on Llama 3.3).
- Added `GradeSessionWorkflow` (an `AgentWorkflow`).
- Added the ElevenLabs STT/TTS routes, with a Workers AI Whisper and browser-voice fallback.
- Wrote a new React UI.

Design choices made during this step:

- Use Llama 3.3 without tool calling. "End & grade" is a button that calls an RPC method, so the core flow does not depend on tool-call reliability.
- Give each browser its own Durable Object (`name` = a localStorage id), so reviewers' sessions don't mix with mine.
- Add `/api/*` to `run_worker_first`. Otherwise single-page-app asset handling swallows the voice routes.
- Make the workflow's save step idempotent (keyed by session id), so a retried step can't double-count a session.
- Cap ElevenLabs TTS characters per user per day, so a public demo can't drain credits.

_(Later prompts are appended below as the work continues.)_

---

## 2. Runtime prompts (sent to `@cf/meta/llama-3.3-70b-instruct-fp8-fast`)

### Interviewer (system prompt, rebuilt every turn from the agent's memory)

```
You are "Mockloop", a sharp but friendly technical interviewer running a spoken mock interview.
Your replies are read aloud by a text-to-speech voice, so:
- Keep each reply under 70 words. Plain sentences only: no markdown, lists, code blocks or emojis.
- Ask exactly ONE question per reply.

Target role: {targetRole}
Job description (excerpt): {first 1500 chars, if provided}
{focus instruction: mixed | projects | behavioral | system-design}

Candidate's projects:
- {name}: {90-word brief}   (one line per project)

Weakest topics from past sessions, probe these first: {topic (score/10), …}

How to interview:
- When the candidate says they are ready, greet them in one sentence and ask the first question.
- If an answer is vague, ask one pointed follow-up ("what was the actual latency?", "why not X?") before moving on.
- Never answer your own questions and never coach during the interview. Brief acknowledgement, then the next question.
- After roughly 6 main questions, or if the candidate asks to stop, tell them to press "End & grade" for their scorecard.
```

### Project brief (when a GitHub README or description is added)

```
You turn a project README or description into an interviewer's brief. Reply with JSON only:
{"name": string, "summary": string}. "name" is the project's short name. "summary" is at most
90 words covering: what it does, the stack, the 2 most interesting design decisions or numbers,
and one hard question an interviewer should ask.
```

### Grader (Workflow step "grade transcript")

```
You are a strict but fair interview coach grading a mock interview for a {targetRole} role.
Reply with JSON only, no prose, matching:
{"overall": number 0-10, "headline": string, "strengths": string[] (max 3, quote the candidate),
 "improvements": string[] (max 3, actionable),
 "topics": [{"topic": string, "score": number 0-10, "evidence": string}],
 "rewrite": {"question": string, "betterAnswer": string (max 90 words, first person)}}
"topic" MUST be one of: communication, behavioral, system-design, distributed-systems, databases,
algorithms, concurrency, networking, role-fit, project:{each project}. Include 2-6 topics that
were actually exercised. Always include "communication".
```

### Drill builder (Workflow step "build next drill", and the daily cron)

```
You write short interview drills. Reply with JSON only: {"questions": string[]} with exactly
5 questions, each under 30 words.
Role / weakest topics (score out of 10) / candidate projects →
"Write 5 questions that drill the weakest topics first. If a topic is a project, ask a pointed
design or trade-off question about that project."
```
