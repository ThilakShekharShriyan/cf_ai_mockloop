import { createWorkersAI } from "workers-ai-provider";
import {
  callable,
  getAgentByName,
  routeAgentRequest,
  type Schedule
} from "agents";
import { AgentWorkflow, type AgentWorkflowStep } from "agents/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { convertToModelMessages, streamText, type UIMessage } from "ai";

// Llama 3.3 70B on Workers AI: the interviewer, the grader and the summarizer.
const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const STT_FALLBACK_MODEL = "@cf/openai/whisper-large-v3-turbo";
// ElevenLabs spend caps. Per user (soft), and site-wide (hard): the user id
// comes from the browser, so only the global cap actually protects credits.
// Past a cap, voice falls back to Whisper (STT) and the browser voice (TTS).
const TTS_DAILY_CHAR_CAP = 20_000;
const GLOBAL_TTS_DAILY_CHARS = 100_000;
const GLOBAL_STT_DAILY_REQUESTS = 400;
const BUDGET_AGENT = "__global-voice-budget__";
const MAX_PROJECTS = 8;

// A fixed topic list keeps memory stable from one session to the next:
// the grader must tag every answer with one of these (or a project name).
export const TOPICS = [
  "communication",
  "behavioral",
  "system-design",
  "distributed-systems",
  "databases",
  "algorithms",
  "concurrency",
  "networking",
  "role-fit"
] as const;

export type Focus = "mixed" | "projects" | "behavioral" | "system-design";

export type Project = {
  id: string;
  name: string;
  url?: string;
  summary: string;
};

export type TopicStat = {
  score: number; // 0-10, exponential moving average
  attempts: number;
  lastSeen: string;
};

export type Scorecard = {
  overall: number;
  headline: string;
  strengths: string[];
  improvements: string[];
  topics: { topic: string; score: number; evidence: string }[];
  rewrite: { question: string; betterAnswer: string };
};

export type SessionRecord = {
  id: string;
  endedAt: string;
  overall: number;
  headline: string;
  turns: number;
};

export type InterviewState = {
  targetRole: string;
  jobDescription: string;
  focus: Focus;
  projects: Project[];
  topics: Record<string, TopicStat>;
  sessions: SessionRecord[];
  lastScorecard: Scorecard | null;
  grading: {
    workflowId: string;
    status: "running" | "done" | "error";
    step: string;
    error?: string;
  } | null;
  drill: { createdAt: string; questions: string[] } | null;
  dailyDrill: { enabled: boolean; scheduleId?: string; localHour?: number };
  tts: { day: string; chars: number };
};

const initialState: InterviewState = {
  targetRole: "Software Engineer",
  jobDescription: "",
  focus: "mixed",
  projects: [],
  topics: {},
  sessions: [],
  lastScorecard: null,
  grading: null,
  drill: null,
  dailyDrill: { enabled: false },
  tts: { day: "", chars: 0 }
};

type GradeParams = {
  sessionId: string;
  transcript: string;
  targetRole: string;
  projectNames: string[];
};

// ---------------------------------------------------------------- helpers

/**
 * Llama 3.3's SSE chunks carry each token twice: in `response` and in
 * `choices[0].delta.content`. workers-ai-provider 3.3.x emits both, so the
 * streamed text comes out doubled ("WelcomeWelcome to the to the…").
 * This wraps the AI binding and drops the duplicate before the provider
 * sees it.
 */
function dedupeStreamingAi(ai: Ai): Ai {
  const run = async (...args: Parameters<Ai["run"]>) => {
    const out = await (ai.run as (...a: unknown[]) => Promise<unknown>)(
      ...args
    );
    if (!(out instanceof ReadableStream)) return out;
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffer = "";
    const fixLine = (line: string) => {
      if (!line.startsWith("data:")) return line;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") return line;
      try {
        const chunk = JSON.parse(payload);
        const delta = chunk?.choices?.[0]?.delta;
        if (chunk?.response && delta?.content) {
          delete delta.content;
          return `data: ${JSON.stringify(chunk)}`;
        }
      } catch {
        /* pass through anything we can't parse */
      }
      return line;
    };
    return out.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(bytes, controller) {
          buffer += decoder.decode(bytes, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const l of lines)
            controller.enqueue(encoder.encode(`${fixLine(l)}\n`));
        },
        flush(controller) {
          if (buffer) controller.enqueue(encoder.encode(fixLine(buffer)));
        }
      })
    );
  };
  return new Proxy(ai, {
    get(target, prop, receiver) {
      if (prop === "run") return run;
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    }
  });
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function weakestTopics(topics: Record<string, TopicStat>, n = 3) {
  return Object.entries(topics)
    .sort((a, b) => a[1].score - b[1].score)
    .slice(0, n)
    .map(([topic, s]) => ({ topic, score: s.score }));
}

function messageText(m: UIMessage) {
  return m.parts
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("")
    .trim();
}

/** Pull the first JSON object out of a model reply (tolerates code fences). */
function parseJsonObject<T>(raw: unknown): T {
  if (raw && typeof raw === "object") return raw as T;
  const text = String(raw ?? "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("model did not return JSON");
  return JSON.parse(text.slice(start, end + 1)) as T;
}

async function runLlama(
  ai: Ai,
  system: string,
  user: string,
  maxTokens = 1024
): Promise<string> {
  const out = (await ai.run(MODEL, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user }
    ],
    max_tokens: maxTokens,
    temperature: 0.2
  })) as { response?: unknown };
  const r = out?.response;
  return typeof r === "string" ? r : JSON.stringify(r ?? "");
}

async function makeDrill(
  ai: Ai,
  targetRole: string,
  weak: { topic: string; score: number }[],
  projectNames: string[]
): Promise<string[]> {
  const raw = await runLlama(
    ai,
    `You write short interview drills. Reply with JSON only: {"questions": string[]} with exactly 5 questions, each under 30 words.`,
    `Role: ${targetRole}
Weakest topics (score out of 10): ${weak.map((w) => `${w.topic}=${w.score}`).join(", ") || "none yet"}
Candidate projects: ${projectNames.join(", ") || "none"}
Write 5 questions that drill the weakest topics first. If a topic is a project, ask a pointed design or trade-off question about that project.`,
    600
  );
  const parsed = parseJsonObject<{ questions?: unknown }>(raw);
  const qs = Array.isArray(parsed.questions) ? parsed.questions : [];
  return qs.map(String).filter(Boolean).slice(0, 5);
}

// ---------------------------------------------------------------- agent

/**
 * One InterviewAgent (a Durable Object) per user. It holds the live
 * interview, and remembers projects, topic scores and past sessions in its
 * own SQLite-backed state.
 */
export class InterviewAgent extends AIChatAgent<Env, InterviewState> {
  initialState = initialState;
  maxPersistedMessages = 200;

  // ---- the live interview --------------------------------------------

  private systemPrompt() {
    const s = this.state;
    const weak = weakestTopics(s.topics);
    const projects = s.projects
      .map((p) => `- ${p.name}: ${p.summary}`)
      .join("\n");
    const focusLine: Record<Focus, string> = {
      mixed:
        "Mix project deep-dives, behavioral (STAR) and system design questions.",
      projects:
        "Focus on deep-dives into the candidate's own projects: design decisions, trade-offs, failures, numbers.",
      behavioral:
        "Focus on behavioral questions. Push for STAR structure and concrete results.",
      "system-design":
        "Focus on system design: requirements, APIs, data model, scaling, failure modes."
    };

    return `You are "Mockloop", a sharp but friendly technical interviewer running a spoken mock interview.
Your replies are read aloud by a text-to-speech voice, so:
- Keep each reply under 70 words. Plain sentences only: no markdown, lists, code blocks or emojis.
- Ask exactly ONE question per reply.

Target role: ${s.targetRole}
${s.jobDescription ? `Job description (excerpt):\n${s.jobDescription.slice(0, 1500)}\n` : ""}
${focusLine[s.focus]}

Candidate's projects:
${projects || "- (none added yet: ask the candidate to describe a recent project)"}

Weakest topics from past sessions, probe these first: ${
      weak.length
        ? weak.map((w) => `${w.topic} (${w.score}/10)`).join(", ")
        : "no history yet"
    }

How to interview:
- When the candidate says they are ready, greet them in one sentence and ask the first question.
- If an answer is vague, ask one pointed follow-up ("what was the actual latency?", "why not X?") before moving on.
- Never answer your own questions and never coach during the interview. Brief acknowledgement, then the next question.
- After roughly 6 main questions, or if the candidate asks to stop, tell them to press "End & grade" for their scorecard.`;
  }

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const workersai = createWorkersAI({
      binding: dedupeStreamingAi(this.env.AI)
    });
    // Keep the prompt inside Llama 3.3's context window on long sessions.
    const recent = this.messages.slice(-40);
    const result = streamText({
      model: workersai(MODEL),
      system: this.systemPrompt(),
      messages: await convertToModelMessages(recent),
      temperature: 0.6,
      maxOutputTokens: 300,
      abortSignal: options?.abortSignal
    });
    return result.toUIMessageStreamResponse();
  }

  // ---- profile & memory (RPC from the browser) -----------------------

  @callable()
  async updateProfile(p: {
    targetRole?: string;
    jobDescription?: string;
    focus?: Focus;
  }) {
    this.setState({
      ...this.state,
      ...(p.targetRole !== undefined && {
        targetRole: p.targetRole.slice(0, 120)
      }),
      ...(p.jobDescription !== undefined && {
        jobDescription: p.jobDescription.slice(0, 6000)
      }),
      ...(p.focus && { focus: p.focus })
    });
  }

  /**
   * Add a project from a public GitHub repo URL (its README is fetched) or
   * from free text. Llama 3.3 condenses it into a short interview brief.
   */
  @callable()
  async addProject(input: string) {
    input = input.trim();
    if (!input) throw new Error("Paste a GitHub repo URL or a description.");
    if (this.state.projects.length >= MAX_PROJECTS)
      throw new Error(`Up to ${MAX_PROJECTS} projects. Remove one first.`);

    let name = "Project";
    let url: string | undefined;
    let source = input;

    const gh = input.match(/github\.com\/([\w.-]+)\/([\w.-]+)/i);
    if (gh) {
      const [, owner, repo] = gh;
      const repoName = repo.replace(/\.git$/, "");
      url = `https://github.com/${owner}/${repoName}`;
      name = repoName;
      const res = await fetch(
        `https://api.github.com/repos/${owner}/${repoName}/readme`,
        {
          headers: {
            Accept: "application/vnd.github.raw+json",
            "User-Agent": "cf-ai-mockloop"
          }
        }
      );
      if (!res.ok)
        throw new Error(
          `Could not read the README of ${owner}/${repoName} (GitHub ${res.status}). Is the repo public?`
        );
      source = (await res.text()).slice(0, 12_000);
    }

    const raw = await runLlama(
      this.env.AI,
      `You turn a project README or description into an interviewer's brief. Reply with JSON only: {"name": string, "summary": string}. "name" is the project's short name. "summary" is at most 90 words covering: what it does, the stack, the 2 most interesting design decisions or numbers, and one hard question an interviewer should ask.`,
      source,
      400
    );
    const parsed = parseJsonObject<{ name?: string; summary?: string }>(raw);
    const project: Project = {
      id: crypto.randomUUID(),
      name: (gh ? name : parsed.name || name).slice(0, 60),
      url,
      summary: String(parsed.summary ?? "").slice(0, 900)
    };
    this.setState({
      ...this.state,
      projects: [...this.state.projects, project]
    });
    return project;
  }

  @callable()
  async removeProject(id: string) {
    this.setState({
      ...this.state,
      projects: this.state.projects.filter((p) => p.id !== id)
    });
  }

  @callable()
  async resetMemory() {
    for (const s of this.getSchedules()) await this.cancelSchedule(s.id);
    this.setState({ ...initialState, projects: this.state.projects });
  }

  // ---- ending a session starts the grading Workflow -----------------

  @callable()
  async endSession() {
    const turns = this.messages
      .map((m) => ({ role: m.role, text: messageText(m) }))
      .filter((t) => t.text && t.role !== "system");
    // The first user turn is the "I'm ready" kickoff, not an answer.
    const answers = turns.filter((t) => t.role === "user").length - 1;
    if (answers < 2)
      throw new Error("Answer at least a couple of questions before grading.");

    const transcript = turns
      .map(
        (t) => `${t.role === "user" ? "CANDIDATE" : "INTERVIEWER"}: ${t.text}`
      )
      .join("\n")
      .slice(-24_000);

    const sessionId = crypto.randomUUID();
    const params: GradeParams = {
      sessionId,
      transcript,
      targetRole: this.state.targetRole,
      projectNames: this.state.projects.map((p) => p.name)
    };
    const workflowId = await this.runWorkflow("GRADE_WORKFLOW", params);
    this.setState({
      ...this.state,
      grading: { workflowId, status: "running", step: "queued" }
    });
    return { workflowId, turns: turns.length };
  }

  /** Read by the Workflow: current topic memory. */
  async getTopics() {
    return this.state.topics;
  }

  /** Called by the Workflow (inside a durable step) to save results. */
  async applyScorecard(
    sessionId: string,
    card: Scorecard,
    drill: string[],
    turns: number
  ) {
    // Idempotent: a retried step must not double-count a session.
    if (this.state.sessions.some((s) => s.id === sessionId)) return;
    const topics = { ...this.state.topics };
    const now = new Date().toISOString();
    for (const t of card.topics) {
      const prev = topics[t.topic];
      const score = Math.max(0, Math.min(10, Number(t.score) || 0));
      topics[t.topic] = prev
        ? {
            score: Math.round((prev.score * 0.6 + score * 0.4) * 10) / 10,
            attempts: prev.attempts + 1,
            lastSeen: now
          }
        : { score, attempts: 1, lastSeen: now };
    }
    this.setState({
      ...this.state,
      topics,
      lastScorecard: card,
      drill: drill.length
        ? { createdAt: now, questions: drill }
        : this.state.drill,
      sessions: [
        {
          id: sessionId,
          endedAt: now,
          overall: card.overall,
          headline: card.headline,
          turns
        },
        ...this.state.sessions
      ].slice(0, 30)
    });
  }

  async onWorkflowProgress(_n: string, workflowId: string, progress: unknown) {
    const step = (progress as { step?: string })?.step ?? "working";
    if (this.state.grading?.workflowId === workflowId)
      this.setState({
        ...this.state,
        grading: { ...this.state.grading, step }
      });
  }

  async onWorkflowComplete(_n: string, workflowId: string) {
    if (this.state.grading?.workflowId === workflowId)
      this.setState({
        ...this.state,
        grading: { ...this.state.grading, status: "done", step: "done" }
      });
  }

  async onWorkflowError(_n: string, workflowId: string, error: string) {
    if (this.state.grading?.workflowId === workflowId)
      this.setState({
        ...this.state,
        grading: {
          ...this.state.grading,
          status: "error",
          step: "failed",
          error
        }
      });
  }

  // ---- daily drill (Agents SDK scheduler, cron) -----------------------

  @callable()
  async setDailyDrill(enabled: boolean, localHour = 8, tzOffsetMinutes = 0) {
    for (const s of this.getSchedules())
      if (s.callback === "dailyDrill") await this.cancelSchedule(s.id);
    if (!enabled) {
      this.setState({ ...this.state, dailyDrill: { enabled: false } });
      return;
    }
    // getTimezoneOffset() is minutes *behind* UTC, so UTC = local + offset.
    const utcHour =
      ((((localHour * 60 + tzOffsetMinutes) / 60) % 24) + 24) % 24;
    const sched = await this.schedule(
      `0 ${Math.floor(utcHour)} * * *`,
      "dailyDrill",
      { reason: "daily" }
    );
    this.setState({
      ...this.state,
      dailyDrill: { enabled: true, scheduleId: sched.id, localHour }
    });
  }

  @callable()
  async drillNow() {
    await this.dailyDrill();
    return this.state.drill;
  }

  async dailyDrill(_payload?: unknown, _task?: Schedule<unknown>) {
    const questions = await makeDrill(
      this.env.AI,
      this.state.targetRole,
      weakestTopics(this.state.topics),
      this.state.projects.map((p) => p.name)
    );
    this.setState({
      ...this.state,
      drill: { createdAt: new Date().toISOString(), questions }
    });
    this.broadcast(JSON.stringify({ type: "drill-ready" }));
  }

  // ---- voice budget --------------------------------------------------

  /** Caps ElevenLabs characters per user per day, so a public demo can't drain credits. */
  async consumeTts(chars: number) {
    const day = today();
    const used = this.state.tts.day === day ? this.state.tts.chars : 0;
    if (used + chars > TTS_DAILY_CHAR_CAP) return false;
    this.setState({ ...this.state, tts: { day, chars: used + chars } });
    return true;
  }

  /**
   * Site-wide daily ElevenLabs budget. Only called on the single
   * BUDGET_AGENT instance; a Durable Object runs one request at a time, so
   * the read-then-write below can't race.
   */
  async consumeGlobalBudget(kind: "tts" | "stt", amount: number) {
    const key = `budget:${today()}:${kind}`;
    const cap =
      kind === "tts" ? GLOBAL_TTS_DAILY_CHARS : GLOBAL_STT_DAILY_REQUESTS;
    const used = (await this.ctx.storage.get<number>(key)) ?? 0;
    if (used + amount > cap) return false;
    await this.ctx.storage.put(key, used + amount);
    return true;
  }
}

async function globalBudget(env: Env, kind: "tts" | "stt", amount: number) {
  const budget = await getAgentByName(env.InterviewAgent, BUDGET_AGENT);
  return budget.consumeGlobalBudget(kind, amount);
}

// ---------------------------------------------------------------- workflow

/**
 * Runs after every session: grade the transcript, update topic memory,
 * build tomorrow's drill. Each step is retried on its own and its result is
 * persisted, so a failure never re-grades or double-counts a session.
 */
export class GradeSessionWorkflow extends AgentWorkflow<
  InterviewAgent,
  GradeParams
> {
  async run(event: AgentWorkflowEvent<GradeParams>, step: AgentWorkflowStep) {
    const { sessionId, transcript, targetRole, projectNames } = event.payload;
    const allowed = [...TOPICS, ...projectNames.map((n) => `project:${n}`)];

    await this.reportProgress({ step: "grading answers" });
    const card = await step.do(
      "grade transcript",
      { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } },
      async () => {
        const raw = await runLlama(
          this.env.AI,
          `You are a strict but fair interview coach grading a mock interview for a ${targetRole} role.
Reply with JSON only, no prose, matching:
{"overall": number 0-10,
 "headline": string (one sentence verdict),
 "strengths": string[] (max 3, specific, quote the candidate),
 "improvements": string[] (max 3, specific and actionable),
 "topics": [{"topic": string, "score": number 0-10, "evidence": string (max 20 words)}],
 "rewrite": {"question": string (the weakest-answered question), "betterAnswer": string (max 90 words, first person, how the candidate should have answered)}}
"topic" MUST be one of: ${allowed.join(", ")}. Include 2-6 topics that were actually exercised. Always include "communication".`,
          `TRANSCRIPT:\n${transcript}`,
          1500
        );
        const c = parseJsonObject<Scorecard>(raw);
        return {
          overall: Math.max(0, Math.min(10, Number(c.overall) || 0)),
          headline: String(c.headline ?? ""),
          strengths: (c.strengths ?? []).map(String).slice(0, 3),
          improvements: (c.improvements ?? []).map(String).slice(0, 3),
          topics: (c.topics ?? [])
            .filter((t) => allowed.includes(t.topic))
            .map((t) => ({
              topic: t.topic,
              score: Number(t.score) || 0,
              evidence: String(t.evidence ?? "")
            })),
          rewrite: {
            question: String(c.rewrite?.question ?? ""),
            betterAnswer: String(c.rewrite?.betterAnswer ?? "")
          }
        } satisfies Scorecard;
      }
    );

    await this.reportProgress({ step: "planning your next drill" });
    const drill = await step.do(
      "build next drill",
      { retries: { limit: 2, delay: "2 seconds" } },
      async () => {
        // Merge this session's scores over stored memory to pick targets.
        const stored = await this.agent.getTopics();
        const merged = { ...stored };
        for (const t of card.topics)
          merged[t.topic] = { score: t.score, attempts: 1, lastSeen: "" };
        return makeDrill(
          this.env.AI,
          targetRole,
          weakestTopics(merged),
          projectNames
        );
      }
    );

    await this.reportProgress({ step: "saving to memory" });
    await step.do("save to agent memory", async () => {
      const turns = transcript.split("\n").length;
      await this.agent.applyScorecard(sessionId, card, drill, turns);
      return true;
    });

    await step.reportComplete({ overall: card.overall });
    return { overall: card.overall };
  }
}

// ---------------------------------------------------------------- voice API

function json(data: unknown, status = 200) {
  return Response.json(data, { status });
}

/** Speech-to-text: ElevenLabs Scribe, falling back to Whisper on Workers AI. */
async function handleStt(request: Request, env: Env) {
  const audio = await request.arrayBuffer();
  if (audio.byteLength < 1000) return json({ text: "" });
  if (audio.byteLength > 4 * 1024 * 1024)
    return json({ error: "answer too long (max ~4 minutes)" }, 413);
  const contentType = request.headers.get("content-type") || "audio/webm";

  if (env.ELEVENLABS_API_KEY && (await globalBudget(env, "stt", 1))) {
    const form = new FormData();
    form.append("model_id", env.ELEVENLABS_STT_MODEL || "scribe_v1");
    form.append(
      "file",
      new Blob([audio], { type: contentType }),
      "answer.webm"
    );
    const res = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
      method: "POST",
      headers: { "xi-api-key": env.ELEVENLABS_API_KEY },
      body: form
    });
    if (res.ok) {
      const data = (await res.json()) as { text?: string };
      return json({ text: (data.text ?? "").trim(), engine: "elevenlabs" });
    }
    console.warn("ElevenLabs STT failed", res.status, await res.text());
  }

  // Workers AI fallback: no key needed.
  const bytes = new Uint8Array(audio);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const out = (await env.AI.run(STT_FALLBACK_MODEL, {
    audio: btoa(bin)
  })) as { text?: string };
  return json({ text: (out.text ?? "").trim(), engine: "workers-ai" });
}

/** Text-to-speech: ElevenLabs Flash, streamed. 503 tells the browser to use its own voice. */
async function handleTts(request: Request, env: Env) {
  if (!env.ELEVENLABS_API_KEY)
    return json({ error: "ELEVENLABS_API_KEY not set", fallback: true }, 503);
  const { text, user } = (await request.json().catch(() => ({}))) as {
    text?: string;
    user?: string;
  };
  const clean = (text ?? "")
    .replace(/[*_#`>]/g, "")
    .trim()
    .slice(0, 600);
  if (!clean || !user) return json({ error: "text and user required" }, 400);

  const agent = await getAgentByName(env.InterviewAgent, user);
  if (
    !(await agent.consumeTts(clean.length)) ||
    !(await globalBudget(env, "tts", clean.length))
  )
    return json({ error: "daily voice budget used", fallback: true }, 429);

  const voice = env.ELEVENLABS_VOICE_ID || "JBFqnCBsd6RMkjVDRZzb";
  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${voice}/stream?output_format=mp3_44100_128`,
    {
      method: "POST",
      headers: {
        "xi-api-key": env.ELEVENLABS_API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        text: clean,
        model_id: env.ELEVENLABS_TTS_MODEL || "eleven_flash_v2_5"
      })
    }
  );
  if (!res.ok || !res.body)
    return json({ error: `ElevenLabs ${res.status}`, fallback: true }, 502);
  return new Response(res.body, {
    headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" }
  });
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/stt" && request.method === "POST")
      return handleStt(request, env);
    if (url.pathname === "/api/tts" && request.method === "POST")
      return handleTts(request, env);
    if (url.pathname === "/api/health")
      return json({
        ok: true,
        voice: env.ELEVENLABS_API_KEY ? "elevenlabs" : "workers-ai+browser"
      });
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
