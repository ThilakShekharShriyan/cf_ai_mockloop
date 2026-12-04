import { createWorkersAI } from "workers-ai-provider";
import {
  callable,
  getAgentByName,
  routeAgentRequest,
  type Connection
} from "agents";
import { AgentWorkflow, type AgentWorkflowStep } from "agents/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { convertToModelMessages, streamText, type UIMessage } from "ai";
import {
  FOCUS_OPTIONS,
  MAX_PROJECTS,
  RUBRIC,
  STT_MAX_BYTES,
  TOPICS,
  isControlMessage,
  scoreTier,
  type Focus,
  type GithubRepo,
  type InterviewState,
  type Project,
  type QuestionFeedback,
  type RubricKey,
  type Scorecard,
  type SessionRecord,
  type TopicStat
} from "./shared";

// Llama 3.3 70B on Workers AI: the interviewer, the grader and the summarizer.
const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const STT_FALLBACK_MODEL = "@cf/openai/whisper-large-v3-turbo";

// ElevenLabs spend caps. The per-user cap is soft (the user id comes from
// the browser); the site-wide caps, kept in one Durable Object, are what
// actually protect the credits. Past a cap, voice falls back to Whisper on
// Workers AI (speech-to-text) and the browser's own voice (text-to-speech).
const USER_TTS_DAILY_CHARS = 20_000;
const GLOBAL_TTS_DAILY_CHARS = 100_000;
const GLOBAL_STT_DAILY_BYTES = 150 * 1024 * 1024; // ~10 h of 32 kbps Opus
const BUDGET_AGENT = "__global-voice-budget__";

const SESSION_HISTORY = 25;
const MAX_GRADED_ANSWERS = 12;
/** A grading run older than this is treated as stuck and can be replaced. */
const GRADING_STALE_MS = 3 * 60_000;
/** overall = 60% mean answer score + 40% mean rubric score */
const ANSWER_WEIGHT = 0.6;
/** New topic score = 60% previous + 40% this session. */
const TOPIC_MEMORY = 0.6;

const USER_ID = /^u-[0-9a-f-]{36}$/;

const initialState: InterviewState = {
  targetRole: "Software Engineer",
  jobDescription: "",
  focus: "mixed",
  projects: [],
  topics: {},
  sessions: [],
  grading: null,
  drill: null,
  dailyDrill: { enabled: false }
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
 * README text for a public repo. Only used when the browser could not send
 * it: raw.githubusercontent.com first (no API rate limit), then the API,
 * which also finds README.rst and friends.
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
      headers: { ...githubHeaders(), Accept: "application/vnd.github.raw+json" }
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

const clamp10 = (n: unknown) =>
  Math.round(Math.max(0, Math.min(10, Number(n) || 0)) * 10) / 10;
const mean = (xs: number[]) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
const strings = (xs: unknown, max: number) =>
  (Array.isArray(xs) ? xs : []).map(String).filter(Boolean).slice(0, max);

/** Pull the first JSON object out of a model reply (tolerates code fences). */
function parseJsonObject<T>(raw: unknown): T {
  if (raw && typeof raw === "object") return raw as T;
  const text = String(raw ?? "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("model did not return JSON");
  return JSON.parse(text.slice(start, end + 1)) as T;
}

/**
 * One Llama 3.3 call. With `schema`, Workers AI JSON mode constrains the
 * output; if JSON mode itself errors, the same prompt is retried without it
 * and parseJsonObject() digs the JSON out of plain text.
 */
async function runLlama(
  ai: Ai,
  system: string,
  user: string,
  maxTokens = 1024,
  schema?: object
): Promise<string> {
  const messages = [
    { role: "system", content: system },
    { role: "user", content: user }
  ];
  const plain = () =>
    ai.run(MODEL, { messages, max_tokens: maxTokens, temperature: 0.2 });
  const out = (await (schema
    ? ai
        .run(MODEL, {
          messages,
          max_tokens: maxTokens,
          temperature: 0.2,
          response_format: { type: "json_schema", json_schema: schema }
        })
        .catch((e: unknown) => {
          console.warn("JSON mode failed, retrying without schema:", e);
          return plain();
        })
    : plain())) as { response?: unknown };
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
    600,
    {
      type: "object",
      properties: { questions: { type: "array", items: { type: "string" } } },
      required: ["questions"]
    }
  );
  return strings(parseJsonObject<{ questions?: unknown }>(raw).questions, 5);
}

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
  if (!Number.isFinite(Number(a.score)) || !a.feedback)
    throw new Error("grader returned an incomplete answer grade");
  const score = clamp10(a.score);
  return {
    question: p.question,
    answerSummary: String(a.answerSummary || p.answer.slice(0, 140)),
    score,
    verdict: scoreTier(score),
    feedback: String(a.feedback),
    topic: allowedTopics.includes(String(a.topic))
      ? String(a.topic)
      : "communication",
    graded: true
  };
}

// ---------------------------------------------------------------- agent

/**
 * One InterviewAgent (a Durable Object) per browser. It runs the live
 * interview and remembers projects, topic scores and past sessions in its
 * own SQLite-backed state, which the Agents SDK syncs to the browser.
 */
export class InterviewAgent extends AIChatAgent<Env, InterviewState> {
  initialState = initialState;
  maxPersistedMessages = 200;

  /** State is server-owned: browsers change it only through @callable methods. */
  validateStateChange(_next: InterviewState, source: Connection | "server") {
    if (source !== "server") throw new Error("State is read-only for clients.");
  }

  /** Upgrade state saved by earlier versions (renamed and removed fields). */
  async onStart() {
    type Legacy = Omit<InterviewState, "sessions"> & {
      lastScorecard?: unknown;
      tts?: unknown;
      sessions: (SessionRecord & { turns?: number })[];
    };
    const s = this.state as Legacy;
    if (!("lastScorecard" in s) && !("tts" in s)) return;
    // The cron callback was renamed; old schedules would call a missing method.
    let legacyDrill = false;
    for (const sch of await this.listSchedules())
      if (sch.callback === "dailyDrill") {
        legacyDrill = true;
        await this.cancelSchedule(sch.id);
      }
    const { lastScorecard: _l, tts: _t, ...rest } = s;
    this.setState({
      ...initialState,
      ...rest,
      sessions: s.sessions.map(({ turns, ...r }) => ({
        ...r,
        answers: r.answers ?? r.scorecard?.questions.length ?? turns ?? 0
      })),
      dailyDrill: legacyDrill
        ? { enabled: false }
        : { enabled: s.dailyDrill.enabled, localHour: s.dailyDrill.localHour }
    });
  }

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
- If the candidate asks you to ask a specific question, ask exactly that question next.
- If an answer is vague, ask one pointed follow-up ("what was the actual latency?", "why not X?") before moving on.
- Never answer your own questions and never coach during the interview. Brief acknowledgement, then the next question.
- After roughly 6 main questions, or if the candidate asks to stop, tell them to press "End & get feedback" for their report.`;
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

  // ---- profile & projects (RPC from the browser) ---------------------

  @callable()
  async updateProfile(p: {
    targetRole?: string;
    jobDescription?: string;
    focus?: Focus;
  }) {
    const focus = FOCUS_OPTIONS.some((f) => f.id === p.focus)
      ? p.focus
      : undefined;
    this.setState({
      ...this.state,
      ...(typeof p.targetRole === "string" &&
        p.targetRole.trim() && {
          targetRole: p.targetRole.trim().slice(0, 120)
        }),
      ...(typeof p.jobDescription === "string" && {
        jobDescription: p.jobDescription.slice(0, 6000)
      }),
      ...(focus && { focus })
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
    input = String(input ?? "").trim();
    if (!input) throw new Error("Paste a GitHub repo URL or a description.");
    if (this.state.projects.length >= MAX_PROJECTS)
      throw new Error(`Up to ${MAX_PROJECTS} projects. Remove one first.`);

    let name = "Project";
    let url: string | undefined;
    let source = input.slice(0, 12_000);

    const gh = input.match(/github\.com\/([\w.-]+)\/([\w.-]+)/i);
    if (gh) {
      const [, owner, repo] = gh;
      const repoName = repo.replace(/\.git$/, "");
      url = `https://github.com/${owner}/${repoName}`;
      name = repoName;
      if (this.state.projects.some((p) => p.url === url))
        throw new Error(`${repoName} is already in your projects.`);
      const text =
        typeof readme === "string" && readme.trim()
          ? readme
          : await fetchReadme(owner, repoName);
      source = text.slice(0, 12_000);
    }

    const raw = await runLlama(
      this.env.AI,
      `You turn a project README or description into an interviewer's brief. Reply with JSON only: {"name": string, "summary": string}. "name" is the project's short name. "summary" is at most 90 words covering: what it does, the stack, the 2 most interesting design decisions or numbers, and one hard question an interviewer should ask.`,
      source,
      400,
      {
        type: "object",
        properties: { name: { type: "string" }, summary: { type: "string" } },
        required: ["name", "summary"]
      }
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
    if (url && this.state.projects.some((p) => p.url === url))
      throw new Error(`${name} is already in your projects.`);
    this.setState({
      ...this.state,
      projects: [...this.state.projects, project]
    });
    return project;
  }

  /** Add several repos at once (the GitHub import picker). */
  @callable()
  async addProjects(items: { url: string; readme?: string }[]) {
    const inputs = (Array.isArray(items) ? items : []).slice(0, MAX_PROJECTS);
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

  /**
   * Public, non-fork repos of a GitHub user, most recently pushed first.
   * Fallback for when the browser can't reach the GitHub API itself.
   */
  @callable()
  async listGithubRepos(username: string): Promise<GithubRepo[]> {
    const user = String(username ?? "")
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

  /** Forget scores, sessions and drills. Projects and the target role stay. */
  @callable()
  async resetMemory() {
    if (this.state.grading?.status === "running")
      await this.terminateWorkflow(this.state.grading.workflowId).catch(
        () => {}
      );
    await this.ctx.storage.delete("lastGradeParams");
    await this.cancelDailyDrills();
    this.setState({
      ...initialState,
      targetRole: this.state.targetRole,
      jobDescription: this.state.jobDescription,
      focus: this.state.focus,
      projects: this.state.projects
    });
  }

  // ---- ending a session starts the grading Workflow -----------------

  @callable()
  async endSession() {
    const g = this.state.grading;
    if (
      g?.status === "running" &&
      Date.now() - Date.parse(g.startedAt) < GRADING_STALE_MS
    )
      throw new Error("Still grading your last session. One moment.");

    const last = this.messages[this.messages.length - 1];
    // Derived from the transcript, so ending the same session twice (double
    // click, second tab) grades it once.
    const sessionId = `s-${last?.id ?? "empty"}`;
    if (this.state.sessions.some((s) => s.id === sessionId))
      return { sessionId, duplicate: true };

    // Control messages ("I'm ready", "ask me X next") are not answers.
    const turns = this.messages
      .map((m) => ({ role: m.role, text: messageText(m) }))
      .filter(
        (t) =>
          t.text &&
          (t.role === "assistant" ||
            (t.role === "user" && !isControlMessage(t.text)))
      );
    const answers = turns.filter((t) => t.role === "user").length;
    if (answers < 2)
      throw new Error("Answer at least two questions before grading.");

    // Pair each interviewer question with the candidate's next reply.
    const qa: GradeParams["qa"] = [];
    for (let i = 0; i < turns.length - 1; i++)
      if (turns[i].role === "assistant" && turns[i + 1].role === "user")
        qa.push({
          question: turns[i].text.slice(0, 800),
          answer: turns[i + 1].text.slice(0, 2500)
        });

    const params: GradeParams = {
      sessionId,
      transcript: turns
        .map(
          (t) => `${t.role === "user" ? "CANDIDATE" : "INTERVIEWER"}: ${t.text}`
        )
        .join("\n")
        .slice(-24_000),
      qa: qa.slice(-MAX_GRADED_ANSWERS),
      targetRole: this.state.targetRole,
      focus: this.state.focus,
      projectNames: this.state.projects.map((p) => p.name)
    };
    // Kept so a failed or stuck run can be retried after the browser has
    // cleared the chat.
    await this.ctx.storage.put("lastGradeParams", params);
    await this.startGrading(params);
    return { sessionId, duplicate: false };
  }

  private async startGrading(params: GradeParams) {
    const workflowId = await this.runWorkflow("GRADE_WORKFLOW", params);
    this.setState({
      ...this.state,
      grading: {
        workflowId,
        sessionId: params.sessionId,
        status: "running",
        step: "queued",
        startedAt: new Date().toISOString()
      }
    });
  }

  /** Re-run grading for the last session. Same session id, so it is saved once. */
  @callable()
  async retryGrading() {
    const params = await this.ctx.storage.get<GradeParams>("lastGradeParams");
    if (!params) throw new Error("Nothing to re-grade.");
    const g = this.state.grading;
    if (this.state.sessions.some((s) => s.id === params.sessionId)) {
      if (g)
        this.setState({
          ...this.state,
          grading: { ...g, status: "done", step: "done" }
        });
      return;
    }
    if (g?.status === "running")
      await this.terminateWorkflow(g.workflowId).catch(() => {});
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
    focus: Focus
  ) {
    // Idempotent: a retried step must not save a session twice. Results for
    // a session that is no longer being graded (memory was reset, or a
    // newer run replaced it) are dropped.
    if (this.state.sessions.some((s) => s.id === sessionId)) return;
    if (this.state.grading?.sessionId !== sessionId) return;

    const topics = { ...this.state.topics };
    const now = new Date().toISOString();
    for (const t of card.topics) {
      const prev = topics[t.topic];
      const score = clamp10(t.score);
      topics[t.topic] = prev
        ? {
            score: clamp10(
              prev.score * TOPIC_MEMORY + score * (1 - TOPIC_MEMORY)
            ),
            attempts: prev.attempts + 1,
            lastSeen: now
          }
        : { score, attempts: 1, lastSeen: now };
    }
    this.setState({
      ...this.state,
      topics,
      drill: drill.length
        ? { createdAt: now, questions: drill }
        : this.state.drill,
      sessions: [
        {
          id: sessionId,
          endedAt: now,
          overall: card.overall,
          headline: card.headline,
          answers: card.questions.length,
          focus,
          scorecard: card
        },
        ...this.state.sessions
      ].slice(0, SESSION_HISTORY)
    });
  }

  private updateGrading(
    workflowId: string,
    patch: Partial<NonNullable<InterviewState["grading"]>>
  ) {
    const g = this.state.grading;
    if (g?.workflowId === workflowId)
      this.setState({ ...this.state, grading: { ...g, ...patch } });
  }

  async onWorkflowProgress(_n: string, workflowId: string, progress: unknown) {
    const step = (
      progress as { step?: NonNullable<InterviewState["grading"]>["step"] }
    )?.step;
    if (step) this.updateGrading(workflowId, { step });
  }

  async onWorkflowComplete(_n: string, workflowId: string) {
    this.updateGrading(workflowId, { status: "done", step: "done" });
  }

  async onWorkflowError(_n: string, workflowId: string, error: string) {
    this.updateGrading(workflowId, { status: "error", step: "failed", error });
  }

  // ---- daily drill (Agents SDK scheduler, cron) -----------------------

  private async cancelDailyDrills(keepId?: string) {
    for (const s of await this.listSchedules())
      if (s.callback === "runScheduledDrill" && s.id !== keepId)
        await this.cancelSchedule(s.id);
  }

  /**
   * Build a new drill every day at `localHour` in the browser's time zone.
   * `tzOffsetMinutes` is Date#getTimezoneOffset() (minutes behind UTC), so
   * UTC = local + offset; minutes are kept for half-hour zones like IST.
   */
  @callable()
  async setDailyDrill(enabled: boolean, localHour = 8, tzOffsetMinutes = 0) {
    if (!enabled) {
      await this.cancelDailyDrills();
      this.setState({ ...this.state, dailyDrill: { enabled: false } });
      return;
    }
    if (!Number.isInteger(localHour) || localHour < 0 || localHour > 23)
      throw new Error("Pick an hour between 0 and 23.");
    if (!Number.isFinite(tzOffsetMinutes) || Math.abs(tzOffsetMinutes) > 840)
      throw new Error("Invalid time zone offset.");
    const utc =
      (((localHour * 60 + Math.round(tzOffsetMinutes)) % 1440) + 1440) % 1440;
    const sched = await this.schedule(
      `${utc % 60} ${Math.floor(utc / 60)} * * *`,
      "runScheduledDrill"
    );
    await this.cancelDailyDrills(sched.id);
    this.setState({ ...this.state, dailyDrill: { enabled: true, localHour } });
  }

  @callable()
  async drillNow() {
    if (!(await this.buildDrill()))
      throw new Error("Couldn't build a drill right now. Try again.");
    return this.state.drill;
  }

  /** Scheduled callback (cron). */
  async runScheduledDrill() {
    if (await this.buildDrill())
      this.broadcast(JSON.stringify({ type: "drill-ready" }));
  }

  /** Returns false (and keeps the current drill) if nothing usable came back. */
  private async buildDrill() {
    const questions = await makeDrill(
      this.env.AI,
      this.state.targetRole,
      weakestTopics(this.state.topics),
      this.state.projects.map((p) => p.name)
    ).catch(() => []);
    if (!questions.length) return false;
    this.setState({
      ...this.state,
      drill: { createdAt: new Date().toISOString(), questions }
    });
    return true;
  }

  // ---- voice budget (kept in storage, not in the broadcast state) -----

  /** Per-user daily ElevenLabs TTS characters. Negative `chars` refunds. */
  async consumeTts(chars: number) {
    const key = `tts:${today()}`;
    const used = (await this.ctx.storage.get<number>(key)) ?? 0;
    if (chars > 0 && used + chars > USER_TTS_DAILY_CHARS) return false;
    await this.ctx.storage.put(key, Math.max(0, used + chars));
    return true;
  }

  /**
   * Site-wide daily ElevenLabs budget. Only called on the single
   * BUDGET_AGENT instance; a Durable Object handles one request at a time,
   * so the read-then-write below can't race. Negative `amount` refunds.
   */
  async consumeGlobalBudget(kind: "tts" | "stt", amount: number) {
    const key = `budget:${today()}:${kind}`;
    const cap =
      kind === "tts" ? GLOBAL_TTS_DAILY_CHARS : GLOBAL_STT_DAILY_BYTES;
    const used = (await this.ctx.storage.get<number>(key)) ?? 0;
    if (amount > 0 && used + amount > cap) return false;
    await this.ctx.storage.put(key, Math.max(0, used + amount));
    return true;
  }
}

async function globalBudget(env: Env, kind: "tts" | "stt", amount: number) {
  const budget = await getAgentByName(env.InterviewAgent, BUDGET_AGENT);
  return budget.consumeGlobalBudget(kind, amount);
}

// ---------------------------------------------------------------- workflow

/**
 * Runs after every session:
 *   1. score each answer      one Llama 3.3 JSON-mode call per answer, each its own step
 *   2. summarize the session  rubric, strengths, fixes, next steps, a stronger answer
 *   3. plan the next drill    targets the weakest topics, old and new (optional)
 *   4. save to agent memory   idempotent, keyed by session id
 * Each step retries on its own and its result is persisted, so a failure in
 * a later step never re-grades earlier answers.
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

    // ---- 1. per-answer scores. Grading every answer in one call as a JSON
    // array drops most of the array at 4+ answers, so each answer is its own
    // call and its own durable step. An answer that still fails is shown as
    // "not graded" and left out of the scores rather than failing the run.
    await this.reportProgress({ step: "score" });
    const graded = await Promise.all(
      qa.map((p, i) =>
        step
          .do(`score answer ${i + 1}`, retries, () =>
            gradeAnswer(this.env.AI, targetRole, allowed, p)
          )
          .catch(
            (): QuestionFeedback => ({
              question: p.question,
              answerSummary: p.answer.slice(0, 140),
              score: 0,
              verdict: "ok",
              feedback: "This answer could not be graded automatically.",
              topic: "communication",
              graded: false
            })
          )
      )
    );
    const scored = graded.filter((q) => q.graded);
    if (!scored.length) throw new Error("Could not grade any answer.");

    // ---- 2. session summary
    await this.reportProgress({ step: "summarize" });
    const summary = await step.do("summarize session", retries, async () => {
      const raw = await runLlama(
        this.env.AI,
        `You are an interview coach writing the end-of-session report for a ${targetRole} mock interview (focus: ${focus}).
You get the transcript and the per-answer grades. Reply with JSON only, shaped like:
{"headline": "one-sentence verdict",
 "rubric": {"clarity": 0-10, "technicalDepth": 0-10, "structure": 0-10, "specificity": 0-10, "ownership": 0-10},
 "strengths": ["max 3, specific, quote the candidate"],
 "improvements": ["max 3, specific and actionable"],
 "nextSteps": ["exactly 3 short concrete actions for the next practice session"],
 "rewrite": {"question": "the weakest-answered question", "betterAnswer": "max 90 words, first person, a strong answer using only facts the candidate mentioned"}}`,
        `PER-ANSWER GRADES:\n${scored
          .map((q, i) => `#${i + 1} [${q.score}/10, ${q.topic}] ${q.feedback}`)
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
      // A summary with a missing rubric would save zeros into long-term
      // memory, so treat it as a bad generation and let the step retry.
      if (
        !c.headline ||
        RUBRIC.some((k) => !Number.isFinite(Number(c.rubric?.[k])))
      )
        throw new Error("summary is missing the headline or rubric");
      return {
        headline: String(c.headline),
        rubric: Object.fromEntries(
          RUBRIC.map((k) => [k, clamp10(c.rubric?.[k])])
        ) as Record<RubricKey, number>,
        strengths: strings(c.strengths, 3),
        improvements: strings(c.improvements, 3),
        nextSteps: strings(c.nextSteps, 3),
        rewrite: {
          question: String(c.rewrite?.question ?? ""),
          betterAnswer: String(c.rewrite?.betterAnswer ?? "")
        }
      };
    });

    // Overall and topic scores are computed, not generated: stable and explainable.
    const overall = clamp10(
      ANSWER_WEIGHT * mean(scored.map((q) => q.score)) +
        (1 - ANSWER_WEIGHT) * mean(RUBRIC.map((k) => summary.rubric[k]))
    );
    const byTopic = new Map<string, QuestionFeedback[]>();
    for (const q of scored)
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
    const card: Scorecard = { overall, ...summary, questions: graded, topics };

    // ---- 3. next drill (nice to have: never blocks saving the report)
    await this.reportProgress({ step: "drill" });
    const drill = await step
      .do(
        "plan next drill",
        { retries: { limit: 2, delay: "2 seconds" } },
        async () => {
          const merged = { ...(await this.agent.getTopics()) };
          for (const t of card.topics)
            merged[t.topic] = { score: t.score, attempts: 1, lastSeen: "" };
          return makeDrill(
            this.env.AI,
            targetRole,
            weakestTopics(merged),
            projectNames
          );
        }
      )
      .catch((): string[] => []);

    // ---- 4. save
    await this.reportProgress({ step: "save" });
    await step.do("save to agent memory", retries, async () => {
      await this.agent.applyScorecard(sessionId, card, drill, focus);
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
  if (Number(request.headers.get("content-length") ?? 0) > STT_MAX_BYTES)
    return json(
      { error: "That answer is too long. Keep it under 3 minutes." },
      413
    );
  const audio = await request.arrayBuffer();
  if (audio.byteLength < 1000) return json({ text: "" });
  if (audio.byteLength > STT_MAX_BYTES)
    return json(
      { error: "That answer is too long. Keep it under 3 minutes." },
      413
    );
  const contentType = request.headers.get("content-type") || "audio/webm";

  if (
    env.ELEVENLABS_API_KEY &&
    (await globalBudget(env, "stt", audio.byteLength))
  ) {
    try {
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
    } catch (e) {
      console.warn("ElevenLabs STT unreachable", e);
    }
    await globalBudget(env, "stt", -audio.byteLength);
  }

  // Workers AI fallback: no key needed.
  try {
    const bytes = new Uint8Array(audio);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000)
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const out = (await env.AI.run(STT_FALLBACK_MODEL, {
      audio: btoa(bin)
    })) as { text?: string };
    return json({ text: (out.text ?? "").trim(), engine: "workers-ai" });
  } catch (e) {
    console.error("Whisper fallback failed", e);
    return json(
      { error: "Transcription failed. Try again or type your answer." },
      502
    );
  }
}

/** Text-to-speech: ElevenLabs Flash, streamed. `fallback: true` tells the browser to use its own voice. */
async function handleTts(request: Request, env: Env) {
  if (!env.ELEVENLABS_API_KEY)
    return json({ error: "ELEVENLABS_API_KEY not set", fallback: true }, 503);
  const body = (await request.json().catch(() => null)) as {
    text?: unknown;
    user?: unknown;
  } | null;
  const text = typeof body?.text === "string" ? body.text : "";
  const user = typeof body?.user === "string" ? body.user : "";
  const clean = text
    .replace(/[*_#`>]/g, "")
    .trim()
    .slice(0, 600);
  if (!clean || !USER_ID.test(user))
    return json({ error: "text and a valid user id are required" }, 400);

  const agent = await getAgentByName(env.InterviewAgent, user);
  if (!(await agent.consumeTts(clean.length)))
    return json({ error: "daily voice budget used", fallback: true }, 429);
  if (!(await globalBudget(env, "tts", clean.length))) {
    await agent.consumeTts(-clean.length);
    return json({ error: "daily voice budget used", fallback: true }, 429);
  }

  const refund = async () => {
    await agent.consumeTts(-clean.length);
    await globalBudget(env, "tts", -clean.length);
  };
  try {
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
    if (!res.ok || !res.body) {
      await refund();
      return json({ error: `ElevenLabs ${res.status}`, fallback: true }, 502);
    }
    return new Response(res.body, {
      headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" }
    });
  } catch (e) {
    console.warn("ElevenLabs TTS unreachable", e);
    await refund();
    return json({ error: "voice unavailable", fallback: true }, 502);
  }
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
