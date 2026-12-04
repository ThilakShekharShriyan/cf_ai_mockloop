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

/** The five skills every session is scored on (0-10 each). */
export const RUBRIC = [
  "clarity",
  "technicalDepth",
  "structure",
  "specificity",
  "ownership"
] as const;
export type RubricKey = (typeof RUBRIC)[number];

export type QuestionFeedback = {
  question: string;
  answerSummary: string;
  score: number;
  verdict: "strong" | "ok" | "weak";
  feedback: string;
  topic: string;
};

export type Scorecard = {
  overall: number;
  headline: string;
  rubric: Record<RubricKey, number>;
  questions: QuestionFeedback[];
  strengths: string[];
  improvements: string[];
  nextSteps: string[];
  topics: { topic: string; score: number; evidence: string }[];
  rewrite: { question: string; betterAnswer: string };
};

export type SessionRecord = {
  id: string;
  endedAt: string;
  overall: number;
  headline: string;
  turns: number;
  focus?: Focus;
  scorecard?: Scorecard;
};

export type GithubRepo = {
  name: string;
  url: string;
  description: string;
  language: string;
  pushedAt: string;
  stars: number;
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
    startedAt?: string;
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
  qa: { question: string; answer: string }[];
  targetRole: string;
  focus: Focus;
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

function githubHeaders(): HeadersInit {
  return {
    Accept: "application/vnd.github+json",
    "User-Agent": "cf-ai-mockloop"
  };
}

/**
 * README text for a public repo. raw.githubusercontent.com first (no API
 * rate limit), then the REST API, which also finds README.rst, docs/, etc.
 */
async function fetchReadme(owner: string, repo: string) {
  for (const file of ["README.md", "readme.md", "Readme.md"]) {
    const res = await fetch(
      `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${file}`,
      { headers: { "User-Agent": "cf-ai-mockloop" } }
    );
    if (res.ok) {
      const text = await res.text();
      if (text.trim()) return text;
    }
  }
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/readme`,
    {
      headers: {
        ...githubHeaders(),
        Accept: "application/vnd.github.raw+json"
      }
    }
  );
  if (res.ok) {
    const text = await res.text();
    if (text.trim()) return text;
  }
  if (res.status === 404)
    throw new Error(
      `${owner}/${repo} has no README (or isn't public). Paste a short description of it instead.`
    );
  throw new Error(`Could not read ${owner}/${repo} (GitHub ${res.status}).`);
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
  maxTokens = 1024,
  schema?: object
): Promise<string> {
  const out = (await ai
    .run(MODEL, {
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ],
      max_tokens: maxTokens,
      temperature: 0.2,
      // Workers AI JSON mode: constrains Llama 3.3 to the schema.
      ...(schema && {
        response_format: { type: "json_schema", json_schema: schema }
      })
    })
    .catch((e: unknown) => {
      if (!schema) throw e;
      console.warn("JSON mode failed, retrying without schema:", e);
      return ai.run(MODEL, {
        messages: [
          { role: "system", content: system },
          { role: "user", content: user }
        ],
        max_tokens: maxTokens,
        temperature: 0.2
      });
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
   * Add a project from a public GitHub repo URL or from free text. Llama 3.3
   * condenses it into a short interview brief. The browser normally sends
   * the README along (`readme`), because GitHub rate-limits unauthenticated
   * API calls from Cloudflare's shared IPs; otherwise the Worker fetches it.
   */
  @callable()
  async addProject(input: string, readme?: string) {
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
      if (this.state.projects.some((p) => p.url === url))
        throw new Error(`${repoName} is already in your projects.`);
      source = (readme?.trim() || (await fetchReadme(owner, repoName))).slice(
        0,
        12_000
      );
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
    // Re-check after the awaits: several adds can run at once.
    if (this.state.projects.length >= MAX_PROJECTS)
      throw new Error(`Up to ${MAX_PROJECTS} projects. Remove one first.`);
    this.setState({
      ...this.state,
      projects: [...this.state.projects, project]
    });
    return project;
  }

  /** Add several repos at once (the GitHub import picker). */
  @callable()
  async addProjects(items: { url: string; readme?: string }[]) {
    const inputs = items.slice(0, MAX_PROJECTS);
    const results = await Promise.allSettled(
      inputs.map((i) => this.addProject(i.url, i.readme))
    );
    return {
      added: results.filter((r) => r.status === "fulfilled").length,
      failed: results.flatMap((r, i) =>
        r.status === "rejected"
          ? [
              {
                input: inputs[i].url,
                error: String(r.reason?.message ?? r.reason)
              }
            ]
          : []
      )
    };
  }

  /** Public, non-fork repos of a GitHub user, most recently pushed first. */
  @callable()
  async listGithubRepos(username: string): Promise<GithubRepo[]> {
    const user = username
      .trim()
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/\/.*$/, "");
    if (!/^[\w-]{1,39}$/.test(user))
      throw new Error("Enter a GitHub username.");
    const res = await fetch(
      `https://api.github.com/users/${user}/repos?sort=pushed&per_page=100&type=owner`,
      { headers: githubHeaders() }
    );
    if (res.status === 404) throw new Error(`No GitHub user "${user}".`);
    if (!res.ok)
      throw new Error(
        `GitHub said ${res.status}${res.status === 403 ? " (rate limit: paste repo URLs instead)" : ""}.`
      );
    const repos = (await res.json()) as {
      name: string;
      html_url: string;
      description: string | null;
      language: string | null;
      pushed_at: string;
      stargazers_count: number;
      fork: boolean;
      archived: boolean;
    }[];
    return repos
      .filter((r) => !r.fork && !r.archived)
      .map((r) => ({
        name: r.name,
        url: r.html_url,
        description: r.description ?? "",
        language: r.language ?? "",
        pushedAt: r.pushed_at,
        stars: r.stargazers_count
      }));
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

    // Pair each interviewer question with the candidate's next reply.
    const qa: GradeParams["qa"] = [];
    for (let i = 0; i < turns.length - 1; i++)
      if (turns[i].role === "assistant" && turns[i + 1].role === "user")
        qa.push({
          question: turns[i].text.slice(0, 800),
          answer: turns[i + 1].text.slice(0, 2500)
        });

    const sessionId = crypto.randomUUID();
    const params: GradeParams = {
      sessionId,
      transcript,
      qa: qa.slice(-12),
      targetRole: this.state.targetRole,
      focus: this.state.focus,
      projectNames: this.state.projects.map((p) => p.name)
    };
    // Kept so a failed or stuck grading run can be retried; the chat itself
    // is cleared by the browser once this returns.
    await this.ctx.storage.put("lastGradeParams", params);
    const workflowId = await this.startGrading(params);
    return { workflowId, turns: turns.length };
  }

  private async startGrading(params: GradeParams) {
    const workflowId = await this.runWorkflow("GRADE_WORKFLOW", params);
    this.setState({
      ...this.state,
      grading: {
        workflowId,
        status: "running",
        step: "queued",
        startedAt: new Date().toISOString()
      }
    });
    return workflowId;
  }

  /** Re-run grading for the last session (same session id, so it can't be counted twice). */
  @callable()
  async retryGrading() {
    const params = await this.ctx.storage.get<GradeParams>("lastGradeParams");
    if (!params) throw new Error("Nothing to re-grade.");
    if (this.state.sessions.some((s) => s.id === params.sessionId)) {
      this.setState({
        ...this.state,
        grading: this.state.grading && {
          ...this.state.grading,
          status: "done",
          step: "done"
        }
      });
      return;
    }
    await this.startGrading(params);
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
    turns: number,
    focus?: Focus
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
          turns,
          focus,
          scorecard: card
        },
        ...this.state.sessions
      ].slice(0, 25)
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

const clamp10 = (n: unknown) =>
  Math.round(Math.max(0, Math.min(10, Number(n) || 0)) * 10) / 10;
const mean = (xs: number[]) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;

/** Grade one question/answer pair: a small, reliable JSON-mode call. */
async function gradeAnswer(
  ai: Ai,
  targetRole: string,
  allowedTopics: string[],
  p: { question: string; answer: string }
): Promise<QuestionFeedback> {
  const raw = await runLlama(
    ai,
    `You are a strict but fair interviewer grading ONE answer from a mock interview for a ${targetRole} role.
Return JSON: {"answerSummary": max 20 words, what the candidate actually said;
 "score": 0-10 (9-10 exceptional, 7-8 solid, 5-6 vague or incomplete, 0-4 wrong, evasive or "I don't know");
 "feedback": max 35 words, the single most useful fix, concrete, in second person;
 "topic": one of ${allowedTopics.join(", ")}}.
Reward specific numbers, trade-offs, ownership ("I decided…") and clear structure. Penalize vagueness, hedging and dodging the question.`,
    `QUESTION: ${p.question}\nANSWER: ${p.answer}`,
    400,
    {
      type: "object",
      properties: {
        answerSummary: { type: "string" },
        score: { type: "number" },
        feedback: { type: "string" },
        topic: { type: "string" }
      },
      required: ["answerSummary", "score", "feedback", "topic"]
    }
  );
  const a = parseJsonObject<Partial<QuestionFeedback>>(raw);
  if (a.score === undefined || !a.feedback)
    throw new Error("grader returned an incomplete answer grade");
  const score = clamp10(a.score);
  return {
    question: p.question,
    answerSummary: String(a.answerSummary || p.answer.slice(0, 140)),
    score,
    verdict: score >= 7.5 ? "strong" : score >= 5 ? "ok" : "weak",
    feedback: String(a.feedback),
    topic: allowedTopics.includes(String(a.topic))
      ? String(a.topic)
      : "communication"
  };
}

/**
 * Runs after every session:
 *   1. score each answer      (Llama 3.3, JSON schema)
 *   2. summarize the session  (Llama 3.3, JSON schema: rubric, strengths, fixes)
 *   3. plan the next drill    (targets the weakest topics, old and new)
 *   4. save to agent memory   (idempotent, keyed by session id)
 * Each step retries on its own and its result is persisted, so a failure in
 * step 3 never re-grades the answers or double-counts a session.
 */
export class GradeSessionWorkflow extends AgentWorkflow<
  InterviewAgent,
  GradeParams
> {
  async run(event: AgentWorkflowEvent<GradeParams>, step: AgentWorkflowStep) {
    const { sessionId, transcript, qa, targetRole, focus, projectNames } =
      event.payload;
    const allowed = [...TOPICS, ...projectNames.map((n) => `project:${n}`)];
    const retries = {
      retries: {
        limit: 3,
        delay: "2 seconds" as const,
        backoff: "exponential" as const
      }
    };

    // ---- 1. per-answer scores
    await this.reportProgress({ step: "score" });
    // One small call per answer, in parallel. A single call that grades
    // every answer as a JSON array tends to come back with most of the
    // array missing once there are 4+ answers.
    const questions = await step.do("score each answer", retries, () =>
      Promise.all(
        qa.map((p) => gradeAnswer(this.env.AI, targetRole, allowed, p))
      )
    );

    // ---- 2. session summary
    await this.reportProgress({ step: "summarize" });
    const summary = await step.do("summarize session", retries, async () => {
      const raw = await runLlama(
        this.env.AI,
        `You are an interview coach writing the end-of-session report for a ${targetRole} mock interview (focus: ${focus}).
You get the transcript and the per-answer grades. Reply with JSON only:
{"headline": one-sentence verdict,
 "rubric": {"clarity", "technicalDepth", "structure", "specificity", "ownership"} each 0-10,
 "strengths": max 3, specific, quote the candidate,
 "improvements": max 3, specific and actionable,
 "nextSteps": exactly 3 short concrete actions for the next practice session,
 "rewrite": {"question": the weakest-answered question, "betterAnswer": max 90 words, first person, a strong answer the candidate could have given using only facts they mentioned}}`,
        `PER-ANSWER GRADES:\n${questions
          .map((q, i) => `#${i} [${q.score}/10, ${q.topic}] ${q.feedback}`)
          .join("\n")}\n\nTRANSCRIPT:\n${transcript.slice(-12_000)}`,
        1500,
        {
          type: "object",
          properties: {
            headline: { type: "string" },
            rubric: {
              type: "object",
              properties: Object.fromEntries(
                RUBRIC.map((k) => [k, { type: "number" }])
              ),
              required: [...RUBRIC]
            },
            strengths: { type: "array", items: { type: "string" } },
            improvements: { type: "array", items: { type: "string" } },
            nextSteps: { type: "array", items: { type: "string" } },
            rewrite: {
              type: "object",
              properties: {
                question: { type: "string" },
                betterAnswer: { type: "string" }
              },
              required: ["question", "betterAnswer"]
            }
          },
          required: [
            "headline",
            "rubric",
            "strengths",
            "improvements",
            "nextSteps",
            "rewrite"
          ]
        }
      );
      const c = parseJsonObject<Partial<Scorecard>>(raw);
      return {
        headline: String(c.headline ?? ""),
        rubric: Object.fromEntries(
          RUBRIC.map((k) => [k, clamp10(c.rubric?.[k])])
        ) as Record<RubricKey, number>,
        strengths: (c.strengths ?? []).map(String).slice(0, 3),
        improvements: (c.improvements ?? []).map(String).slice(0, 3),
        nextSteps: (c.nextSteps ?? []).map(String).slice(0, 3),
        rewrite: {
          question: String(c.rewrite?.question ?? ""),
          betterAnswer: String(c.rewrite?.betterAnswer ?? "")
        }
      };
    });

    // Overall and topic scores are computed, not generated: stable and explainable.
    const overall = clamp10(
      0.6 * mean(questions.map((q) => q.score)) +
        0.4 * mean(RUBRIC.map((k) => summary.rubric[k]))
    );
    const byTopic = new Map<string, QuestionFeedback[]>();
    for (const q of questions)
      byTopic.set(q.topic, [...(byTopic.get(q.topic) ?? []), q]);
    const topics: Scorecard["topics"] = [...byTopic].map(([topic, qs]) => {
      const worst = qs.reduce((a, b) => (b.score < a.score ? b : a));
      return {
        topic,
        score: clamp10(mean(qs.map((q) => q.score))),
        evidence: worst.feedback
      };
    });
    if (!byTopic.has("communication"))
      topics.push({
        topic: "communication",
        score: clamp10((summary.rubric.clarity + summary.rubric.structure) / 2),
        evidence: "From the clarity and structure rubric scores."
      });
    const card: Scorecard = { overall, ...summary, questions, topics };

    // ---- 3. next drill
    await this.reportProgress({ step: "drill" });
    const drill = await step.do(
      "plan next drill",
      { retries: { limit: 2, delay: "2 seconds" } },
      async () => {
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

    // ---- 4. save
    await this.reportProgress({ step: "save" });
    await step.do("save to agent memory", async () => {
      await this.agent.applyScorecard(sessionId, card, drill, qa.length, focus);
      return true;
    });

    await step.reportComplete({ overall });
    return { overall };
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
