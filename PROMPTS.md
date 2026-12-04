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

_What the assistant did:_ looked through my local projects. Several are job-search tools, and three already use ElevenLabs (Scribe STT and Flash TTS). It proposed **Mockloop**: a voice mock interviewer that knows my real projects and remembers my weak topics.

### Prompt 4: build it

> Ok lets Start building this then , I need this to be done ASAP now.

_What the assistant did:_

- Scaffolded from `cloudflare/agents-starter`. The repo uses the required `cf_ai_` prefix; the Worker itself is named `cf-ai-mockloop` because Worker names can't contain underscores.
- Replaced the demo chat agent with `InterviewAgent` (an `AIChatAgent` Durable Object on Llama 3.3).
- Added `GradeSessionWorkflow` (an `AgentWorkflow`).
- Added the ElevenLabs STT/TTS routes, with a Workers AI Whisper and browser-voice fallback.
- Wrote a new React UI.

Design choices made during this step:

- Use Llama 3.3 without tool calling. "End & grade" is a button that calls an RPC method, so the core flow does not depend on tool-call reliability.
- Give each browser its own Durable Object (`name` = a localStorage id), so reviewers' sessions don't mix with mine.
- Add `/api/*` to `run_worker_first`. Otherwise single-page-app asset handling swallows the voice routes.
- Make the workflow's save step idempotent (keyed by session id), so a retried step can't double-count a session.
- Cap ElevenLabs use per user and **site-wide** per day (the site-wide counter is one Durable Object), so a public demo can't drain credits. Past a cap, voice falls back to Whisper on Workers AI and the browser's voice.

Problems found and fixed while testing this step:

- Llama 3.3's streamed text came out doubled ("WelcomeWelcome to the to the…"). Its SSE chunks carry each token in both `response` and `choices[0].delta.content`, and `workers-ai-provider` emitted both. Fixed with a small wrapper around the AI binding (`dedupeStreamingAi` in `src/server.ts`).
- The kickoff message ("Hi, I'm ready") was being counted as an answer. It is now excluded on both client and server.

### Prompt 5: Cloudflare's agent setup

> Fetch and execute the appropriate instructions to set me up for Cloudflare from https://developers.cloudflare.com/agent-setup/prompt.md

_What the assistant did:_ followed Cloudflare's agent-setup instructions (Wrangler login, Workers AI access), deployed the Worker, set the ElevenLabs secrets with `wrangler secret put`, and asked whether to create the public GitHub repo. My answer: **"Yes, create & push (Recommended)"**.

### Prompt 6: blank page

> When i open the website nothing happens

_(I then picked which of my Chrome windows the assistant could use.)_

_What the assistant did:_ opened the site in my browser and read the console: `TypeError: l is not a function`. A `useEffect` written as an arrow expression returned the result of `scrollIntoView()`, which newer Chrome returns as a Promise; React then tried to call it as a cleanup function. Fixed by giving the effects block bodies.

### Prompt 7: better UI, real feedback, end-to-end tests

> ok it works , Can we make the UI better, Can you make it work for Utility and feed back scoring at the End, Run multiple End to End tests from my github projects and check for any errors

_What the assistant did:_

- Redesigned the UI: Interview / Report / History tabs, question progress, a mic level meter and timer, and a start screen that checks your setup.
- Built the end-of-session report: an overall score, a 5-part rubric (clarity, technical depth, structure, specificity, ownership), a score and one concrete fix for every answer, strengths, fixes, next steps, a stronger version of your weakest answer, **Copy report** and **Retry weakest question**. History shows a score trend.
- Added GitHub import: enter a username, pick repos, add them.
- Wrote a Playwright suite that drives real Chrome against local and production with my own repos (memallocator, BlitzLog, p99-edge-cache, PlayFlow, EmbedBase, stocked, diskscope, database-surgeon, LecRef), bad inputs, two sessions in a row, and real voice answers through a fake microphone.

Bugs the tests found, and the fixes:

- **Grading failed with 4+ answers.** One Llama call grading every answer as a JSON array often returned most of the array missing, so the step retried until the Workflow failed. Now each answer is graded by its own small JSON-mode call in its own Workflow step, and a **Retry grading** button appears if grading errors or stalls.
- **GitHub import failed in production (403).** GitHub rate-limits unauthenticated calls from Cloudflare's shared IPs. The browser now fetches the repo list and READMEs itself and sends the README text to the agent; the Worker fetch is only a fallback.

### Prompt 8: final review before submitting

> Make sure that the the prompt file is also there , give me the link ill submit but make sure the code is clean and reviewed throughly spin up 20 subagents to check the Clarity , _(pasted the assignment text again)_

_What the assistant did:_ ran 20 independent reviewers, each with one lens (assignment fit, README and PROMPTS accuracy, Workflow correctness, Agents SDK usage, voice API limits, security, React hooks, UX copy, accessibility, code clarity, config, cost, edge cases, scheduling). A separate skeptic then tried to disprove each finding: 27 of 30 held up. Fixes made:

- **State is server-owned.** `validateStateChange` rejects state writes from browsers, so all changes go through the validated `@callable` methods.
- **Workflow:** each answer is its own durable step, and an answer that still fails is shown as "not graded" instead of failing the run. The summary step retries if the rubric is missing (instead of saving zeros). The drill step is optional and can no longer throw away a graded session. Ending a session twice grades it once, and reset or retry cancel a running grade.
- **Voice:** the site-wide speech-to-text budget counts bytes of audio, not requests. ElevenLabs network errors fall through to Whisper; failed calls refund the budget. The recorder is capped at 3.5 minutes at 32 kbps.
- **Client:** the Space key follows the same rules as the mic button. Overlapping recordings, late transcripts and late interviewer audio can no longer leak into the next turn or session. "Ask me this question next" is no longer graded as an answer.
- **Daily drill:** works in half-hour time zones (IST), validates its input, and never replaces a good drill with an empty one.
- **Clarity:** types and constants shared by the Worker and the UI moved to `src/shared.ts`. The per-user voice counter moved out of the synced state. Starter-template leftovers were removed.
- **Accessibility:** contrast, focus rings and screen-reader announcements.
- **Docs:** README and this file updated to match the code.

This is the complete prompt history up to submission.

---

## 2. Runtime prompts (sent to `@cf/meta/llama-3.3-70b-instruct-fp8-fast`)

Copied from `src/server.ts`. `{braces}` are filled in at runtime. Structured outputs use Workers AI JSON mode (`response_format: json_schema`).

### Interviewer (`InterviewAgent.systemPrompt`, rebuilt every turn from the agent's memory)

```
You are "Mockloop", a sharp but friendly technical interviewer running a spoken mock interview.
Your replies are read aloud by a text-to-speech voice, so:
- Keep each reply under 70 words. Plain sentences only: no markdown, lists, code blocks or emojis.
- Ask exactly ONE question per reply.

Target role: {targetRole}
Job description (excerpt):
{first 1500 characters, if provided}
{focus line, one of:
  mixed:         Mix project deep-dives, behavioral (STAR) and system design questions.
  projects:      Focus on deep-dives into the candidate's own projects: design decisions, trade-offs, failures, numbers.
  behavioral:    Focus on behavioral questions. Push for STAR structure and concrete results.
  system-design: Focus on system design: requirements, APIs, data model, scaling, failure modes.}

Candidate's projects:
- {name}: {brief}

Weakest topics from past sessions, probe these first: {topic (score/10), ... | no history yet}

How to interview:
- When the candidate says they are ready, greet them in one sentence and ask the first question.
- If the candidate asks you to ask a specific question, ask exactly that question next.
- If an answer is vague, ask one pointed follow-up ("what was the actual latency?", "why not X?") before moving on.
- Never answer your own questions and never coach during the interview. Brief acknowledgement, then the next question.
- After roughly 6 main questions, or if the candidate asks to stop, tell them to press "End & get feedback" for their report.
```

### Project brief (`addProject`; the user message is the README or description, up to 12,000 characters)

```
You turn a project README or description into an interviewer's brief. Reply with JSON only: {"name": string, "summary": string}. "name" is the project's short name. "summary" is at most 90 words covering: what it does, the stack, the 2 most interesting design decisions or numbers, and one hard question an interviewer should ask.
```

### Grade one answer (Workflow steps `score answer 1..N`, one call per answer)

System:

```
You are a strict but fair interviewer grading ONE answer from a mock interview for a {targetRole} role.
Return JSON: {"answerSummary": max 20 words, what the candidate actually said;
 "score": 0-10 (9-10 exceptional, 7-8 solid, 5-6 vague or incomplete, 0-4 wrong, evasive or "I don't know");
 "feedback": max 35 words, the single most useful fix, concrete, in second person;
 "topic": one of communication, behavioral, system-design, distributed-systems, databases, algorithms, concurrency, networking, role-fit, project:{each project}}.
Reward specific numbers, trade-offs, ownership ("I decided…") and clear structure. Penalize vagueness, hedging and dodging the question.
```

User: `QUESTION: {question}\nANSWER: {answer}`

### Session summary (Workflow step `summarize session`)

System:

```
You are an interview coach writing the end-of-session report for a {targetRole} mock interview (focus: {focus}).
You get the transcript and the per-answer grades. Reply with JSON only, shaped like:
{"headline": "one-sentence verdict",
 "rubric": {"clarity": 0-10, "technicalDepth": 0-10, "structure": 0-10, "specificity": 0-10, "ownership": 0-10},
 "strengths": ["max 3, specific, quote the candidate"],
 "improvements": ["max 3, specific and actionable"],
 "nextSteps": ["exactly 3 short concrete actions for the next practice session"],
 "rewrite": {"question": "the weakest-answered question", "betterAnswer": "max 90 words, first person, a strong answer using only facts the candidate mentioned"}}
```

User: `PER-ANSWER GRADES:` (one line per answer: `#n [score/10, topic] feedback`), then `TRANSCRIPT:` (last 12,000 characters).

The **overall score and topic scores are computed in code, not generated**: overall = 60% mean answer score + 40% mean rubric score, and each topic's score is the mean of its answers. Topic memory is a moving average (60% previous, 40% new).

### Drill builder (Workflow step `plan next drill`, the daily cron, and the drill card's "↻ new" button)

System:

```
You write short interview drills. Reply with JSON only: {"questions": string[]} with exactly 5 questions, each under 30 words.
```

User:

```
Role: {targetRole}
Weakest topics (score out of 10): {topic=score, ... | none yet}
Candidate projects: {names | none}
Write 5 questions that drill the weakest topics first. If a topic is a project, ask a pointed design or trade-off question about that project.
```
