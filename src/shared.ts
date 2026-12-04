// Types and constants shared by the Worker (server.ts) and the browser
// (app.tsx). Keep this file free of runtime dependencies on either side.

export const MAX_PROJECTS = 8;
/** Roughly how many main questions one interview has. */
export const TARGET_QUESTIONS = 6;

// Recording limits. The client stops at MAX_RECORDING_SECONDS at
// RECORDING_BITRATE, which stays well under STT_MAX_BYTES on the server.
export const MAX_RECORDING_SECONDS = 210;
export const RECORDING_BITRATE = 32_000;
export const STT_MAX_BYTES = 2 * 1024 * 1024;

// "Control" messages the browser sends on the user's behalf. They steer the
// interviewer but are not answers, so they are never graded or counted.
export const KICKOFF = "Hi, I'm ready. Let's begin.";
export const KICKOFF_WITH_QUESTION =
  "Hi, I'm ready. Let's begin with this question: ";
export const PRACTICE_PREFIX = "Ask me this question next: ";

export function isControlMessage(text: string) {
  return (
    text === KICKOFF ||
    text.startsWith(KICKOFF_WITH_QUESTION) ||
    text.startsWith(PRACTICE_PREFIX)
  );
}

// ---------------------------------------------------------------- domain

export type Focus = "mixed" | "projects" | "behavioral" | "system-design";

export const FOCUS_OPTIONS: { id: Focus; label: string; hint: string }[] = [
  { id: "mixed", label: "Mixed", hint: "Projects, behavioral and design" },
  { id: "projects", label: "Projects", hint: "Deep-dives into your repos" },
  { id: "behavioral", label: "Behavioral", hint: "STAR stories" },
  { id: "system-design", label: "System design", hint: "Scale and trade-offs" }
];

export function focusLabel(focus: Focus | undefined) {
  return FOCUS_OPTIONS.find((f) => f.id === focus)?.label ?? "Mixed";
}

/** Topics the grader may tag an answer with (plus `project:<name>`). */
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

/** The five skills every session is scored on, 0-10 each. */
export const RUBRIC = [
  "clarity",
  "technicalDepth",
  "structure",
  "specificity",
  "ownership"
] as const;
export type RubricKey = (typeof RUBRIC)[number];

export type ScoreTier = "strong" | "ok" | "weak";
export function scoreTier(score: number): ScoreTier {
  return score >= 7.5 ? "strong" : score >= 5 ? "ok" : "weak";
}

export type Project = {
  id: string;
  name: string;
  url?: string;
  summary: string;
};

export type TopicStat = {
  score: number; // 0-10, moving average across sessions
  attempts: number;
  lastSeen: string;
};

export type QuestionFeedback = {
  question: string;
  answerSummary: string;
  score: number;
  verdict: ScoreTier;
  feedback: string;
  topic: string;
  /** false when the grader failed on this answer; left out of the scores. */
  graded?: boolean;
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
  answers: number;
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

export type GradingState = {
  workflowId: string;
  sessionId: string;
  status: "running" | "done" | "error";
  step: "queued" | "score" | "summarize" | "drill" | "save" | "done" | "failed";
  startedAt: string;
  error?: string;
};

/** Everything the agent remembers about one user. Synced live to the browser. */
export type InterviewState = {
  targetRole: string;
  jobDescription: string;
  focus: Focus;
  projects: Project[];
  topics: Record<string, TopicStat>;
  /** Newest first, capped. Each keeps its full scorecard for the report view. */
  sessions: SessionRecord[];
  grading: GradingState | null;
  drill: { createdAt: string; questions: string[] } | null;
  dailyDrill: { enabled: boolean; localHour?: number };
};
