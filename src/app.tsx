import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import type { UIMessage } from "ai";
import type { InterviewAgent } from "./server";
import {
  FOCUS_OPTIONS,
  KICKOFF,
  KICKOFF_WITH_QUESTION,
  MAX_PROJECTS,
  MAX_RECORDING_SECONDS,
  PRACTICE_PREFIX,
  RECORDING_BITRATE,
  TARGET_QUESTIONS,
  focusLabel,
  isControlMessage,
  scoreTier,
  type GithubRepo,
  type InterviewState,
  type QuestionFeedback,
  type RubricKey,
  type Scorecard,
  type SessionRecord
} from "./shared";

// ---------------------------------------------------------------- helpers

// One stable id per browser = one InterviewAgent Durable Object = one memory.
function getUserId() {
  let id = localStorage.getItem("mockloop-user");
  if (!id) {
    id = `u-${crypto.randomUUID()}`;
    localStorage.setItem("mockloop-user", id);
  }
  return id;
}

function textOf(m: UIMessage) {
  return m.parts
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("")
    .trim();
}

const RUBRIC_LABELS: Record<RubricKey, [string, string]> = {
  clarity: ["Clarity", "Easy to follow, no rambling"],
  technicalDepth: ["Technical depth", "Mechanisms, not buzzwords"],
  structure: ["Structure", "Context, action, result"],
  specificity: ["Specificity", "Numbers, names, trade-offs"],
  ownership: ["Ownership", "What you decided and did"]
};

const TIER_TEXT = {
  strong: "text-emerald-700",
  ok: "text-amber-700",
  weak: "text-rose-700"
} as const;
const TIER_BG = {
  strong: "bg-emerald-500",
  ok: "bg-amber-400",
  weak: "bg-rose-500"
} as const;
const scoreColor = (score: number) => TIER_TEXT[scoreTier(score)];
const scoreBg = (score: number) => TIER_BG[scoreTier(score)];

function topicLabel(t: string) {
  return t.startsWith("project:")
    ? t.slice(8)
    : t.replace(/-/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

function reportMarkdown(s: SessionRecord, c: Scorecard) {
  const lines = [
    `# Mockloop report: ${c.overall}/10`,
    `${new Date(s.endedAt).toLocaleString()} · focus: ${s.focus ?? "mixed"}`,
    "",
    `> ${c.headline}`,
    ""
  ];
  if (c.rubric) {
    lines.push("## Rubric");
    for (const k of Object.keys(RUBRIC_LABELS) as RubricKey[])
      lines.push(`- ${RUBRIC_LABELS[k][0]}: ${c.rubric[k]}/10`);
    lines.push("");
  }
  if (c.questions?.length) {
    lines.push("## Answers");
    c.questions.forEach((q, i) =>
      lines.push(
        `${i + 1}. **${q.question}** (${q.score}/10)`,
        `   - You said: ${q.answerSummary}`,
        `   - Fix: ${q.feedback}`
      )
    );
    lines.push("");
  }
  lines.push("## Strengths", ...c.strengths.map((x) => `- ${x}`), "");
  lines.push("## Fix next time", ...c.improvements.map((x) => `- ${x}`), "");
  if (c.nextSteps?.length)
    lines.push("## Next steps", ...c.nextSteps.map((x) => `- [ ] ${x}`), "");
  if (c.rewrite?.betterAnswer)
    lines.push(
      "## A stronger answer",
      `**Q:** ${c.rewrite.question}`,
      "",
      c.rewrite.betterAnswer
    );
  return lines.join("\n");
}

// GitHub calls run in the browser: unauthenticated API calls from a Worker
// share Cloudflare's IPs and hit GitHub's rate limit (403) almost at once.
// The agent's own fetch is the fallback.
const GH_REPO = /github\.com\/([\w.-]+)\/([\w.-]+)/i;

async function browserRepos(username: string): Promise<GithubRepo[] | null> {
  const user = username
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\/.*$/, "");
  if (!/^[\w-]{1,39}$/.test(user)) return null;
  const res = await fetch(
    `https://api.github.com/users/${user}/repos?sort=pushed&per_page=100&type=owner`
  ).catch(() => null);
  if (!res?.ok) {
    if (res?.status === 404) throw new Error(`No GitHub user "${user}".`);
    return null;
  }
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

async function browserReadme(url: string): Promise<string | undefined> {
  const m = url.match(GH_REPO);
  if (!m) return undefined;
  const [, owner, repo] = m;
  const name = repo.replace(/\.git$/, "");
  // One API call finds the README whatever its file name is.
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${name}/readme`,
    { headers: { Accept: "application/vnd.github.raw+json" } }
  ).catch(() => null);
  if (res?.ok) return res.text();
  // Only if the API itself is rate limited, try the raw file.
  if (res?.status === 403 || res?.status === 429) {
    const raw = await fetch(
      `https://raw.githubusercontent.com/${owner}/${name}/HEAD/README.md`
    ).catch(() => null);
    if (raw?.ok) return raw.text();
  }
  return undefined;
}

// ---------------------------------------------------------------- styles

const card = "rounded-2xl border border-stone-200/80 bg-white shadow-sm";
const btn =
  "inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-40";
const btnPrimary = `${btn} bg-orange-600 text-white hover:bg-orange-700 shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500 focus-visible:ring-offset-2`;
const btnGhost = `${btn} border border-stone-300 bg-white text-stone-700 hover:bg-stone-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500`;
const input =
  "w-full rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm outline-none transition focus:border-orange-500 focus:ring-2 focus:ring-orange-300";
const label =
  "mb-1 block text-[11px] font-semibold uppercase tracking-wide text-stone-500";

function Card({
  title,
  action,
  children,
  className = ""
}: {
  title?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`${card} p-4 ${className}`}>
      {(title || action) && (
        <div className="mb-3 flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-stone-900">{title}</h3>
          {action}
        </div>
      )}
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- voice

type MicState = "idle" | "starting" | "recording" | "transcribing";

/**
 * Push-to-talk recorder: records with MediaRecorder, then posts the audio to
 * /api/stt. `discard()` drops any recording or transcript still in flight
 * (used when the session ends), so it can't leak into the next session.
 */
function useRecorder(onText: (t: string) => void) {
  const [mic, setMic] = useState<MicState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const rec = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const busy = useRef(false); // a start() is in progress or recording
  const wantStop = useRef(false); // released before the mic was ready
  const generation = useRef(0);
  const timers = useRef<{ tick?: number; raf?: number; ctx?: AudioContext }>(
    {}
  );

  const cleanup = () => {
    window.clearInterval(timers.current.tick);
    if (timers.current.raf) cancelAnimationFrame(timers.current.raf);
    timers.current.ctx?.close().catch(() => {});
    timers.current = {};
    setLevel(0);
  };

  const stop = useCallback(() => {
    if (rec.current?.state === "recording") rec.current.stop();
    else if (busy.current) wantStop.current = true;
  }, []);

  const start = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    wantStop.current = false;
    setError(null);
    setMic("starting");
    const gen = generation.current;
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (wantStop.current || gen !== generation.current) {
        stream.getTracks().forEach((t) => t.stop());
        busy.current = false;
        setMic("idle");
        return;
      }
      const media = stream;
      const r = new MediaRecorder(media, {
        audioBitsPerSecond: RECORDING_BITRATE
      });
      chunks.current = [];
      r.ondataavailable = (e) => {
        if (e.data.size) chunks.current.push(e.data);
      };
      r.onstop = async () => {
        media.getTracks().forEach((t) => t.stop());
        cleanup();
        rec.current = null;
        busy.current = false;
        if (gen !== generation.current) return setMic("idle");
        const blob = new Blob(chunks.current, { type: r.mimeType });
        setMic("transcribing");
        try {
          const res = await fetch("/api/stt", {
            method: "POST",
            headers: { "content-type": r.mimeType || "audio/webm" },
            body: blob
          });
          const data = (await res.json().catch(() => ({}))) as {
            text?: string;
            error?: string;
          };
          if (!res.ok)
            throw new Error(
              data.error || `Transcription failed (${res.status}).`
            );
          if (gen !== generation.current) return;
          if (data.text) onText(data.text);
          else setError("Didn't catch that. Try again, a little closer.");
        } catch (e) {
          if (gen === generation.current)
            setError(String((e as Error).message ?? e));
        } finally {
          setMic("idle");
        }
      };

      // Live input level, so you can see the mic is hearing you
      // (updated ~12 times a second, not every frame).
      const ctx = new AudioContext();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      ctx.createMediaStreamSource(media).connect(analyser);
      const buf = new Uint8Array(analyser.frequencyBinCount);
      let lastPaint = 0;
      const loop = (t: number) => {
        if (t - lastPaint > 80) {
          lastPaint = t;
          analyser.getByteTimeDomainData(buf);
          let peak = 0;
          for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
          setLevel(Math.min(1, peak / 64));
        }
        timers.current.raf = requestAnimationFrame(loop);
      };
      timers.current.ctx = ctx;
      timers.current.raf = requestAnimationFrame(loop);
      setSeconds(0);
      let elapsed = 0;
      timers.current.tick = window.setInterval(() => {
        elapsed += 1;
        setSeconds(elapsed);
        // Keep each upload well under the server's size limit.
        if (elapsed >= MAX_RECORDING_SECONDS && r.state === "recording")
          r.stop();
      }, 1000);

      r.start();
      rec.current = r;
      setMic("recording");
    } catch {
      stream?.getTracks().forEach((t) => t.stop());
      cleanup();
      busy.current = false;
      setMic("idle");
      setError("Microphone blocked. Allow mic access, or type your answer.");
    }
  }, [onText]);

  /** Stop and throw away whatever is being recorded or transcribed. */
  const discard = useCallback(() => {
    generation.current += 1;
    wantStop.current = true;
    if (rec.current?.state === "recording") rec.current.stop();
    setError(null);
  }, []);

  return { mic, start, stop, discard, error, seconds, level };
}

/**
 * Speaks the interviewer's replies: ElevenLabs via /api/tts, or the browser's
 * own voice when that is unavailable. `cancel()` also stops a reply whose
 * audio is still being fetched, so it never plays over a recording.
 */
function useSpeaker(userId: string) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const pending = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const [speaking, setSpeaking] = useState(false);

  const cancel = useCallback(() => {
    generation.current += 1;
    pending.current?.abort();
    pending.current = null;
    if (audio.current) {
      audio.current.pause();
      URL.revokeObjectURL(audio.current.src);
      audio.current = null;
    }
    window.speechSynthesis?.cancel();
    setSpeaking(false);
  }, []);

  const speak = useCallback(
    async (text: string) => {
      cancel();
      if (!text) return;
      const gen = generation.current;
      const ctrl = new AbortController();
      pending.current = ctrl;
      setSpeaking(true);
      try {
        const res = await fetch("/api/tts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text, user: userId }),
          signal: ctrl.signal
        });
        if (!res.ok) throw new Error("fallback");
        const blob = await res.blob();
        if (gen !== generation.current) return;
        const url = URL.createObjectURL(blob);
        const a = new Audio(url);
        audio.current = a;
        a.onended = () => {
          setSpeaking(false);
          URL.revokeObjectURL(url);
        };
        await a.play();
      } catch {
        if (gen !== generation.current) return; // cancelled
        // No ElevenLabs key, budget used, or autoplay blocked: browser voice.
        if (!window.speechSynthesis) return setSpeaking(false);
        const u = new SpeechSynthesisUtterance(text);
        u.onend = () => setSpeaking(false);
        u.onerror = () => setSpeaking(false);
        window.speechSynthesis.speak(u);
      } finally {
        if (pending.current === ctrl) pending.current = null;
      }
    },
    [userId, cancel]
  );

  return { speak, cancel, speaking };
}

// ---------------------------------------------------------------- app

type View = "interview" | "report" | "history";
type AgentHandle = ReturnType<typeof useAgent<InterviewAgent, InterviewState>>;
type Run = (fn: () => Promise<unknown>) => Promise<boolean>;

export default function App() {
  const [userId] = useState(getUserId);
  const [state, setState] = useState<InterviewState | null>(null);
  const [connected, setConnected] = useState(false);
  const [voiceOn, setVoiceOn] = useState(
    () => localStorage.getItem("mockloop-voice") !== "off"
  );
  const [view, setView] = useState<View>("interview");
  const [openSession, setOpenSession] = useState<string | null>(null);
  const [toast, setToast] = useState<{
    kind: "info" | "error";
    text: string;
  } | null>(null);

  const agent = useAgent<InterviewAgent, InterviewState>({
    agent: "InterviewAgent",
    name: userId,
    onStateUpdate: (s) => setState(s),
    onOpen: () => setConnected(true),
    onClose: () => setConnected(false),
    onMessage: (m: MessageEvent) => {
      try {
        if (JSON.parse(String(m.data)).type === "drill-ready")
          setToast({ kind: "info", text: "Your daily drill is ready." });
      } catch {
        /* not ours */
      }
    }
  });

  const { messages, sendMessage, clearHistory, status } = useAgentChat({
    agent
  });
  const busy = status === "streaming" || status === "submitted";

  const { speak, cancel, speaking } = useSpeaker(userId);
  const send = useCallback(
    (text: string) => {
      if (!text.trim()) return;
      cancel();
      sendMessage({ role: "user", parts: [{ type: "text", text }] });
    },
    [sendMessage, cancel]
  );
  const recorder = useRecorder(send);

  // Speak each finished interviewer turn.
  const spokenId = useRef<string | null>(null);
  const wasBusy = useRef(false);
  useEffect(() => {
    const last = messages[messages.length - 1];
    if (wasBusy.current && !busy && last?.role === "assistant") {
      if (voiceOn && spokenId.current !== last.id) speak(textOf(last));
      spokenId.current = last.id;
    }
    wasBusy.current = busy;
  }, [busy, messages, voiceOn, speak]);

  // One rule for both the mic button and the Space key.
  const { mic, start, stop } = recorder;
  const canRecord = connected && messages.length > 0 && !busy && mic === "idle";

  // Space bar = hold to talk (when not typing in a field).
  useEffect(() => {
    if (view !== "interview") return;
    const typing = (e: KeyboardEvent) =>
      (e.target as HTMLElement)?.closest("input,textarea,select,button");
    const down = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat || typing(e)) return;
      e.preventDefault();
      if (!canRecord) return;
      cancel();
      start();
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "Space" && !typing(e)) stop();
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", stop); // key released outside the tab
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", stop);
    };
  }, [view, canRecord, start, stop, cancel]);

  const run: Run = async (fn) => {
    setToast(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setToast({ kind: "error", text: String((e as Error).message ?? e) });
      return false;
    }
  };

  // "I'm ready" and "ask me X next" are not answers (same rule as the server).
  const answers = messages.filter(
    (m) => m.role === "user" && !isControlMessage(textOf(m))
  ).length;
  const grading = state?.grading?.status === "running";

  const endAndGrade = () =>
    run(async () => {
      cancel();
      recorder.discard();
      await agent.stub.endSession();
      clearHistory();
      setOpenSession(null);
      setView("report");
    });

  const practice = (q: string) => {
    setView("interview");
    send(
      messages.length
        ? `${PRACTICE_PREFIX}${q}`
        : `${KICKOFF_WITH_QUESTION}${q}`
    );
  };

  const sessions = state?.sessions ?? [];
  const avg = sessions.length
    ? sessions.slice(0, 5).reduce((a, s) => a + s.overall, 0) /
      Math.min(5, sessions.length)
    : null;
  const trend =
    sessions.length >= 2 ? sessions[0].overall - sessions[1].overall : null;

  return (
    <div className="min-h-full bg-[#faf8f5] text-stone-900">
      {/* ---------------- header */}
      <header className="sticky top-0 z-10 border-b border-stone-200/80 bg-white/90 backdrop-blur">
        <div className="mx-auto flex max-w-[1400px] items-center justify-between gap-4 px-6 py-3">
          <div className="flex items-center gap-3">
            <div className="grid h-9 w-9 place-items-center rounded-xl bg-gradient-to-br from-orange-400 to-orange-600 text-white shadow-sm">
              <MicIcon size={18} />
            </div>
            <div>
              <h1 className="text-base font-semibold leading-tight">
                Mockloop
              </h1>
              <p className="text-xs text-stone-500">
                {state
                  ? `${state.targetRole} · ${focusLabel(state.focus)} interview`
                  : "Voice mock interviews that remember your weak spots"}
              </p>
            </div>
          </div>

          <div className="hidden items-center gap-6 md:flex">
            <Stat label="Sessions" value={String(sessions.length)} />
            <Stat
              label="Avg (last 5)"
              value={avg === null ? "-" : avg.toFixed(1)}
            />
            <Stat
              label="Last change"
              value={
                trend === null
                  ? "-"
                  : `${trend >= 0 ? "▲" : "▼"} ${Math.abs(trend).toFixed(1)}`
              }
              tone={
                trend === null
                  ? undefined
                  : trend >= 0
                    ? "text-emerald-600"
                    : "text-rose-600"
              }
            />
          </div>

          <div className="flex items-center gap-4 text-sm">
            <label className="flex cursor-pointer items-center gap-2 text-stone-600">
              <span className="relative inline-flex">
                <input
                  type="checkbox"
                  className="peer sr-only"
                  checked={voiceOn}
                  onChange={(e) => {
                    setVoiceOn(e.target.checked);
                    localStorage.setItem(
                      "mockloop-voice",
                      e.target.checked ? "on" : "off"
                    );
                    if (!e.target.checked) cancel();
                  }}
                />
                <span className="h-5 w-9 rounded-full bg-stone-300 transition peer-checked:bg-orange-500" />
                <span className="absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow transition peer-checked:translate-x-4" />
              </span>
              Interviewer voice
            </label>
            <span className="flex items-center gap-1.5 text-xs text-stone-500">
              <span
                className={`h-2 w-2 rounded-full ${connected ? "bg-emerald-500" : "animate-pulse bg-stone-300"}`}
              />
              {connected ? "connected" : "connecting"}
            </span>
          </div>
        </div>
      </header>

      {toast && (
        <div
          aria-live="polite"
          data-testid="toast"
          className={`mx-auto mt-4 flex max-w-[1400px] items-center justify-between rounded-xl px-4 py-2.5 text-sm ${
            toast.kind === "error"
              ? "bg-rose-50 text-rose-800 ring-1 ring-rose-200"
              : "bg-amber-50 text-amber-900 ring-1 ring-amber-200"
          }`}
        >
          {toast.text}
          <button
            aria-label="Dismiss"
            className="ml-4 opacity-60 hover:opacity-100"
            onClick={() => setToast(null)}
          >
            ✕
          </button>
        </div>
      )}

      <main className="mx-auto grid max-w-[1400px] gap-5 p-6 lg:grid-cols-[300px_minmax(0,1fr)_300px]">
        {/* ---------------- left: setup */}
        <aside className="space-y-5">
          {state ? (
            <>
              <SetupCard state={state} agent={agent} run={run} />
              <ProjectsCard state={state} agent={agent} run={run} />
            </>
          ) : (
            <Skeleton />
          )}
        </aside>

        {/* ---------------- center */}
        <section className="min-w-0">
          <nav className="mb-3 flex gap-1 rounded-xl bg-stone-200/60 p-1 text-sm font-medium">
            {(
              [
                ["interview", "Interview"],
                ["report", "Report"],
                [
                  "history",
                  `History${sessions.length ? ` (${sessions.length})` : ""}`
                ]
              ] as [View, string][]
            ).map(([id, name]) => (
              <button
                key={id}
                aria-current={view === id ? "page" : undefined}
                onClick={() => {
                  setView(id);
                  if (id === "report") setOpenSession(null);
                }}
                className={`flex-1 rounded-lg px-3 py-1.5 transition ${
                  view === id
                    ? "bg-white text-stone-900 shadow-sm"
                    : "text-stone-500 hover:text-stone-800"
                }`}
              >
                {name}
                {id === "report" && state?.grading?.status === "running" && (
                  <span className="ml-1.5 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-orange-500 align-middle" />
                )}
              </button>
            ))}
          </nav>

          {view === "interview" && (
            <InterviewPanel
              state={state}
              connected={connected}
              messages={messages}
              status={status}
              busy={busy}
              answers={answers}
              recorder={recorder}
              speaking={speaking}
              cancelVoice={cancel}
              send={send}
              canRecord={canRecord}
              grading={grading}
              onDiscard={() => {
                cancel();
                recorder.discard();
                clearHistory();
              }}
              onEnd={endAndGrade}
            />
          )}
          {view === "report" && state && (
            <ReportPanel
              state={state}
              sessionId={openSession}
              onPractice={practice}
              onNew={() => {
                setView("interview");
                if (!messages.length) send(KICKOFF);
              }}
              onHistory={() => setView("history")}
              onRetryGrading={() => run(() => agent.stub.retryGrading())}
            />
          )}
          {view === "history" && state && (
            <HistoryPanel
              sessions={sessions}
              onOpen={(id) => {
                setOpenSession(id);
                setView("report");
              }}
            />
          )}
        </section>

        {/* ---------------- right: memory */}
        <aside className="space-y-5">
          {state ? (
            <>
              <DrillCard
                state={state}
                agent={agent}
                run={run}
                onPractice={practice}
              />
              <MemoryCard state={state} agent={agent} run={run} />
            </>
          ) : (
            <Skeleton />
          )}
        </aside>
      </main>
    </div>
  );
}

function Stat({
  label: l,
  value,
  tone
}: {
  label: string;
  value: string;
  tone?: string;
}) {
  return (
    <div className="text-right">
      <div className={`text-lg font-semibold leading-tight ${tone ?? ""}`}>
        {value}
      </div>
      <div className="text-[11px] uppercase tracking-wide text-stone-400">
        {l}
      </div>
    </div>
  );
}

function Skeleton() {
  return <div className={`${card} h-48 animate-pulse bg-stone-100/60`} />;
}

// ---------------------------------------------------------------- interview

function InterviewPanel(props: {
  state: InterviewState | null;
  connected: boolean;
  messages: UIMessage[];
  status: string;
  busy: boolean;
  answers: number;
  recorder: ReturnType<typeof useRecorder>;
  canRecord: boolean;
  grading: boolean;
  speaking: boolean;
  cancelVoice: () => void;
  send: (t: string) => void;
  onDiscard: () => void;
  onEnd: () => void;
}) {
  const {
    state,
    connected,
    messages,
    status,
    busy,
    answers,
    recorder,
    canRecord,
    grading,
    speaking,
    cancelVoice,
    send,
    onDiscard,
    onEnd
  } = props;
  const [draft, setDraft] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Block body: newer Chrome returns a Promise from scrollIntoView, and an
    // effect must not return anything but a cleanup function.
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  const { mic, start, stop, error, seconds, level } = recorder;
  let qNum = 0;
  const visible = messages.filter(
    (m) => !(m.role === "user" && textOf(m) === KICKOFF)
  );

  return (
    <div
      className={`${card} flex h-[calc(100vh-170px)] min-h-[520px] flex-col`}
    >
      <div className="flex items-center justify-between gap-3 border-b border-stone-100 px-5 py-3">
        <div className="flex items-center gap-3">
          <div className="flex gap-1" aria-hidden>
            {Array.from({ length: TARGET_QUESTIONS }, (_, i) => (
              <span
                key={i}
                className={`h-1.5 w-5 rounded-full ${i < answers ? "bg-orange-500" : "bg-stone-200"}`}
              />
            ))}
          </div>
          <span className="text-xs text-stone-500" data-testid="answer-count">
            {messages.length
              ? `${answers} answered${answers >= TARGET_QUESTIONS ? " · ready to grade" : ""}`
              : "Not started"}
          </span>
        </div>
        <div className="flex gap-2">
          <button
            className={btnGhost}
            disabled={!messages.length || busy || mic !== "idle"}
            onClick={onDiscard}
          >
            Discard
          </button>
          <button
            className={btnPrimary}
            disabled={answers < 2 || busy || grading || mic !== "idle"}
            title={
              answers < 2
                ? "Answer at least 2 questions first"
                : grading
                  ? "Still grading your last session"
                  : ""
            }
            onClick={onEnd}
          >
            End &amp; get feedback
          </button>
        </div>
      </div>

      <div
        className="flex-1 space-y-4 overflow-y-auto px-5 py-5"
        role="log"
        aria-live="polite"
        aria-label="Interview transcript"
      >
        {!messages.length && (
          <StartScreen
            state={state}
            connected={connected}
            onStart={() => send(KICKOFF)}
          />
        )}
        {visible.map((m) => {
          const text = textOf(m);
          if (m.role === "assistant") {
            qNum++;
            return (
              <div key={m.id} className="flex gap-3" data-role="interviewer">
                <div className="mt-5 grid h-8 w-8 shrink-0 place-items-center rounded-full bg-stone-900 text-xs font-semibold text-white">
                  AI
                </div>
                <div className="max-w-[85%]">
                  <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-stone-500">
                    Interviewer · Q{qNum}
                  </div>
                  <div className="rounded-2xl rounded-tl-sm bg-stone-100 px-4 py-2.5 text-[15px] leading-relaxed text-stone-900">
                    {text || <TypingDots />}
                  </div>
                </div>
              </div>
            );
          }
          return (
            <div key={m.id} className="flex justify-end" data-role="candidate">
              <div className="max-w-[80%]">
                <div className="mb-1 text-right text-[11px] font-semibold uppercase tracking-wide text-stone-500">
                  You
                </div>
                <div className="rounded-2xl rounded-tr-sm bg-orange-600 px-4 py-2.5 text-[15px] leading-relaxed text-white">
                  {text}
                </div>
              </div>
            </div>
          );
        })}
        {status === "submitted" && (
          <div className="flex gap-3">
            <div className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-stone-900 text-xs font-semibold text-white">
              AI
            </div>
            <div className="rounded-2xl bg-stone-100 px-4 py-3">
              <TypingDots />
            </div>
          </div>
        )}
        <div ref={endRef} />
      </div>

      <div className="border-t border-stone-100 px-5 py-4">
        <div className="flex items-center gap-3">
          <button
            aria-label={
              mic === "recording" ? "Stop recording and send" : "Record answer"
            }
            aria-pressed={mic === "recording"}
            data-testid="mic"
            disabled={!canRecord && mic !== "recording"}
            onClick={() => {
              if (mic === "recording") stop();
              else {
                cancelVoice();
                start();
              }
            }}
            className={`relative grid h-14 w-14 shrink-0 place-items-center rounded-full text-white shadow-md transition disabled:opacity-40 ${
              mic === "recording"
                ? "bg-rose-600"
                : "bg-orange-600 hover:scale-105 hover:bg-orange-700"
            }`}
          >
            {mic === "recording" && (
              <span
                className="absolute inset-0 rounded-full bg-rose-400/50"
                style={{ transform: `scale(${1 + level * 0.6})` }}
              />
            )}
            <span className="relative">
              {mic === "transcribing" ? (
                <Spinner />
              ) : mic === "recording" ? (
                <span className="block h-4 w-4 rounded-sm bg-white" />
              ) : (
                <MicIcon size={22} />
              )}
            </span>
          </button>

          {mic === "recording" ? (
            <div className="flex flex-1 items-center gap-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">
              <span className="h-2 w-2 animate-pulse rounded-full bg-rose-500" />
              Recording {Math.floor(seconds / 60)}:
              {String(seconds % 60).padStart(2, "0")}
              <span className="text-rose-500/80">
                · click the button or release Space to send
              </span>
            </div>
          ) : (
            <form
              className="flex flex-1 gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                send(draft);
                setDraft("");
              }}
            >
              <input
                aria-label="Your answer"
                className={input}
                placeholder={
                  mic === "transcribing"
                    ? "Transcribing your answer…"
                    : messages.length
                      ? "…or type your answer"
                      : "Start the interview first"
                }
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                disabled={busy || !messages.length}
              />
              <button className={btnGhost} disabled={busy || !draft.trim()}>
                Send
              </button>
            </form>
          )}
          {speaking && (
            <button className={btnGhost} onClick={cancelVoice}>
              Skip voice
            </button>
          )}
        </div>
        <p className="mt-2 text-xs text-stone-500" aria-live="polite">
          {mic === "recording" ? (
            <span className="sr-only">Recording. Release to send.</span>
          ) : mic === "transcribing" ? (
            <span className="sr-only">Transcribing your answer.</span>
          ) : null}
          {error ? (
            <span className="text-rose-700">{error}</span>
          ) : (
            <>
              Hold{" "}
              <kbd className="rounded border border-stone-300 px-1">Space</kbd>{" "}
              to talk. Answer like it's real: numbers, trade-offs, what you
              decided.
            </>
          )}
        </p>
      </div>
    </div>
  );
}

function StartScreen({
  state,
  connected,
  onStart
}: {
  state: InterviewState | null;
  connected: boolean;
  onStart: () => void;
}) {
  const projects = state?.projects.length ?? 0;
  const weak = state
    ? Object.entries(state.topics)
        .sort((a, b) => a[1].score - b[1].score)
        .slice(0, 2)
    : [];
  return (
    <div className="mx-auto flex h-full max-w-lg flex-col items-center justify-center py-8 text-center">
      <div className="mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-orange-50 text-orange-500">
        <MicIcon size={26} />
      </div>
      <h2 className="text-xl font-semibold">Ready for a mock interview?</h2>
      <p className="mt-2 text-sm text-stone-500">
        About {TARGET_QUESTIONS} questions, answered out loud. When you're done,
        you get a scored report with feedback on every answer.
      </p>
      <ul className="mt-6 w-full space-y-2 text-left text-sm">
        <Check ok>
          Role: <b>{state?.targetRole ?? "…"}</b>, focus{" "}
          <b>{focusLabel(state?.focus)}</b>
        </Check>
        <Check ok={projects > 0}>
          {projects
            ? `${projects} project${projects > 1 ? "s" : ""} loaded: you'll be asked about them`
            : "No projects yet: import your GitHub repos on the left for project deep-dives"}
        </Check>
        <Check ok={!!state?.jobDescription}>
          {state?.jobDescription
            ? "Job description loaded"
            : "Optional: paste a job description to tailor questions"}
        </Check>
        {weak.length > 0 && (
          <Check ok>
            Will probe your weak spots:{" "}
            {weak.map(([t]) => topicLabel(t)).join(", ")}
          </Check>
        )}
      </ul>
      <button
        className={`${btnPrimary} mt-7 px-6 py-2.5 text-base`}
        disabled={!connected}
        onClick={onStart}
      >
        Start interview
      </button>
    </div>
  );
}

function Check({ ok, children }: { ok?: boolean; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2 rounded-lg bg-stone-50 px-3 py-2">
      <span
        className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full text-[10px] text-white ${ok ? "bg-emerald-500" : "bg-stone-300"}`}
      >
        {ok ? "✓" : "·"}
      </span>
      <span className="text-stone-700">{children}</span>
    </li>
  );
}

// ---------------------------------------------------------------- report

const STEPS: [string, string][] = [
  ["score", "Scoring each answer"],
  ["summarize", "Writing your report"],
  ["drill", "Planning your next drill"],
  ["save", "Saving to memory"]
];

function GradingProgress({
  grading,
  onRetry
}: {
  grading: InterviewState["grading"];
  onRetry: () => void;
}) {
  const current = STEPS.findIndex(([k]) => k === grading?.step);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(t);
  }, []);
  const slow =
    grading?.status === "running" &&
    !!grading.startedAt &&
    now - Date.parse(grading.startedAt) > 120_000;
  return (
    <div className={`${card} p-8`} data-testid="grading">
      <h2 className="text-lg font-semibold" aria-live="assertive">
        {grading?.status === "error"
          ? "Grading failed"
          : "Grading your interview…"}
      </h2>
      <p className="mt-1 text-sm text-stone-500">
        {grading?.status === "error"
          ? grading.error
          : "A Cloudflare Workflow is running. Each step retries on its own, so a hiccup won't lose your session."}
      </p>
      <ol className="mt-6 space-y-3">
        {STEPS.map(([k, name], i) => {
          const done = current > i;
          const active = current === i && grading?.status === "running";
          return (
            <li
              key={k}
              className="flex items-center gap-3 text-sm"
              aria-current={active ? "step" : undefined}
            >
              <span
                className={`grid h-6 w-6 place-items-center rounded-full text-xs font-semibold ${
                  done
                    ? "bg-emerald-500 text-white"
                    : active
                      ? "bg-orange-500 text-white"
                      : "bg-stone-200 text-stone-500"
                }`}
              >
                {done ? "✓" : active ? <Spinner small /> : i + 1}
              </span>
              <span className={active ? "font-medium" : "text-stone-600"}>
                {name}
              </span>
            </li>
          );
        })}
      </ol>
      {(grading?.status === "error" || slow) && (
        <div className="mt-6 flex items-center gap-3 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {slow
            ? "This is taking longer than usual."
            : "Your answers are saved."}
          <button className={btnPrimary} onClick={onRetry}>
            Retry grading
          </button>
        </div>
      )}
    </div>
  );
}

function ReportPanel({
  state,
  sessionId,
  onPractice,
  onNew,
  onHistory,
  onRetryGrading
}: {
  state: InterviewState;
  sessionId: string | null;
  onPractice: (q: string) => void;
  onNew: () => void;
  onHistory: () => void;
  onRetryGrading: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const grading = state.grading;
  if (!sessionId && grading && grading.status !== "done")
    return <GradingProgress grading={grading} onRetry={onRetryGrading} />;

  const session = sessionId
    ? state.sessions.find((s) => s.id === sessionId)
    : state.sessions[0];
  const c =
    session?.scorecard ??
    (sessionId ? null : (state.sessions[0]?.scorecard ?? null));
  if (!session || !c)
    return (
      <div className={`${card} p-10 text-center`}>
        <h2 className="text-lg font-semibold">No report yet</h2>
        <p className="mt-2 text-sm text-stone-500">
          Finish an interview and click <b>End &amp; get feedback</b>. Your
          scored report shows up here.
        </p>
        <button className={`${btnPrimary} mt-5`} onClick={onNew}>
          Start an interview
        </button>
      </div>
    );

  const weakest = (c.questions ?? [])
    .filter((q) => q.graded !== false)
    .sort((a, b) => a.score - b.score)[0];

  return (
    <div className="space-y-5" data-testid="report">
      <div className={`${card} p-6`}>
        <div className="flex flex-wrap items-center gap-6">
          <ScoreRing score={c.overall} />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold uppercase tracking-wide text-stone-400">
              {new Date(session.endedAt).toLocaleString()} ·{" "}
              {focusLabel(session.focus)} ·{" "}
              {session.answers ?? c.questions?.length} answers
            </div>
            <p className="mt-1 text-lg font-medium leading-snug">
              {c.headline}
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              {weakest && (
                <button
                  className={btnPrimary}
                  onClick={() => onPractice(weakest.question)}
                >
                  Retry weakest question
                </button>
              )}
              <button className={btnGhost} onClick={onNew}>
                New interview
              </button>
              <button
                className={btnGhost}
                onClick={async () => {
                  await navigator.clipboard.writeText(
                    reportMarkdown(session, c)
                  );
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                {copied ? "Copied ✓" : "Copy report"}
              </button>
              {state.sessions.length > 1 && (
                <button className={btnGhost} onClick={onHistory}>
                  All sessions
                </button>
              )}
            </div>
          </div>
        </div>

        {c.rubric && (
          <div
            className="mt-6 grid gap-x-8 gap-y-3 border-t border-stone-100 pt-5 sm:grid-cols-2"
            data-testid="rubric"
          >
            {(Object.keys(RUBRIC_LABELS) as RubricKey[]).map((k) => (
              <div key={k}>
                <div className="flex items-baseline justify-between text-sm">
                  <span className="font-medium">{RUBRIC_LABELS[k][0]}</span>
                  <span className={`font-semibold ${scoreColor(c.rubric[k])}`}>
                    {c.rubric[k]}
                  </span>
                </div>
                <div className="mt-1 h-1.5 rounded-full bg-stone-100">
                  <div
                    className={`h-full rounded-full ${scoreBg(c.rubric[k])}`}
                    style={{ width: `${c.rubric[k] * 10}%` }}
                  />
                </div>
                <div className="mt-0.5 text-[11px] text-stone-400">
                  {RUBRIC_LABELS[k][1]}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {!!c.questions?.length && (
        <Card title="Answer by answer">
          <ol className="space-y-3" data-testid="questions">
            {c.questions.map((q, i) => (
              <QuestionRow
                key={i}
                i={i}
                q={q}
                onPractice={() => onPractice(q.question)}
              />
            ))}
          </ol>
        </Card>
      )}

      <div className="grid gap-5 md:grid-cols-2">
        <Card title={<span className="text-emerald-700">What worked</span>}>
          <ul className="space-y-2 text-sm">
            {c.strengths.map((s) => (
              <li key={s} className="flex gap-2">
                <span className="text-emerald-500">●</span>
                {s}
              </li>
            ))}
          </ul>
        </Card>
        <Card title={<span className="text-rose-700">Fix next time</span>}>
          <ul className="space-y-2 text-sm">
            {c.improvements.map((s) => (
              <li key={s} className="flex gap-2">
                <span className="text-rose-500">●</span>
                {s}
              </li>
            ))}
          </ul>
        </Card>
      </div>

      {c.rewrite?.betterAnswer && (
        <Card title="A stronger answer, using your own facts">
          <p className="text-xs font-medium text-stone-500">
            Q: {c.rewrite.question}
          </p>
          <blockquote className="mt-2 border-l-2 border-orange-400 pl-3 text-sm leading-relaxed text-stone-700">
            {c.rewrite.betterAnswer}
          </blockquote>
        </Card>
      )}

      {!!c.nextSteps?.length && (
        <Card title="Next practice session">
          <ul className="space-y-2 text-sm">
            {c.nextSteps.map((s) => (
              <li key={s}>
                <label className="flex gap-2">
                  <input type="checkbox" className="mt-1 accent-orange-500" />
                  {s}
                </label>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

function QuestionRow({
  i,
  q,
  onPractice
}: {
  i: number;
  q: QuestionFeedback;
  onPractice: () => void;
}) {
  const [open, setOpen] = useState(q.verdict !== "strong");
  const ungraded = q.graded === false;
  const pill = ungraded
    ? "bg-stone-100 text-stone-600 ring-stone-200"
    : q.verdict === "strong"
      ? "bg-emerald-50 text-emerald-700 ring-emerald-200"
      : q.verdict === "ok"
        ? "bg-amber-50 text-amber-700 ring-amber-200"
        : "bg-rose-50 text-rose-700 ring-rose-200";
  return (
    <li className="rounded-xl border border-stone-200/80">
      <button
        className="flex w-full items-start gap-3 px-4 py-3 text-left"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <span className="mt-0.5 text-xs font-semibold text-stone-400">
          Q{i + 1}
        </span>
        <span className="flex-1 text-sm font-medium leading-snug">
          {q.question}
        </span>
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ${pill}`}
        >
          {ungraded ? "not graded" : `${q.score}/10`}
        </span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-stone-100 px-4 py-3 pl-11 text-sm">
          <p>
            <span className="font-medium text-stone-500">You said: </span>
            {q.answerSummary}
          </p>
          <p>
            <span className="font-medium text-stone-500">Feedback: </span>
            {q.feedback}
          </p>
          <div className="flex items-center justify-between pt-1">
            <span className="rounded-md bg-stone-100 px-2 py-0.5 text-xs text-stone-600">
              {topicLabel(q.topic)}
            </span>
            {q.verdict !== "strong" && (
              <button
                className="text-xs font-medium text-orange-700 hover:underline"
                onClick={onPractice}
              >
                Practice this again →
              </button>
            )}
          </div>
        </div>
      )}
    </li>
  );
}

function ScoreRing({ score }: { score: number }) {
  const r = 42;
  const circ = 2 * Math.PI * r;
  const color = { strong: "#10b981", ok: "#f59e0b", weak: "#f43f5e" }[
    scoreTier(score)
  ];
  return (
    <div className="relative h-28 w-28 shrink-0" data-testid="overall">
      <svg viewBox="0 0 100 100" className="-rotate-90" aria-hidden>
        <circle
          cx="50"
          cy="50"
          r={r}
          fill="none"
          stroke="#f5f5f4"
          strokeWidth="9"
        />
        <circle
          cx="50"
          cy="50"
          r={r}
          fill="none"
          stroke={color}
          strokeWidth="9"
          strokeLinecap="round"
          strokeDasharray={circ}
          strokeDashoffset={circ * (1 - score / 10)}
          style={{ transition: "stroke-dashoffset 0.8s ease" }}
        />
      </svg>
      <div className="absolute inset-0 grid place-items-center">
        <div className="text-center">
          <div className="text-3xl font-bold leading-none">{score}</div>
          <div className="text-xs text-stone-400">out of 10</div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- history

function HistoryPanel({
  sessions,
  onOpen
}: {
  sessions: SessionRecord[];
  onOpen: (id: string) => void;
}) {
  const points = useMemo(() => [...sessions].reverse(), [sessions]);
  if (!sessions.length)
    return (
      <div className={`${card} p-10 text-center text-sm text-stone-500`}>
        No sessions yet. Your score trend appears here after your first graded
        interview.
      </div>
    );
  const w = 600;
  const h = 140;
  const x = (i: number) =>
    points.length === 1 ? w / 2 : 20 + (i * (w - 40)) / (points.length - 1);
  const y = (v: number) => h - 15 - (v / 10) * (h - 30);
  return (
    <div className="space-y-5">
      <Card title="Score trend">
        <svg
          viewBox={`0 0 ${w} ${h}`}
          className="w-full"
          aria-label="Overall score per session"
        >
          {[2.5, 5, 7.5].map((g) => (
            <line key={g} x1="0" x2={w} y1={y(g)} y2={y(g)} stroke="#f0eeeb" />
          ))}
          <polyline
            fill="none"
            stroke="#f97316"
            strokeWidth="2.5"
            points={points.map((p, i) => `${x(i)},${y(p.overall)}`).join(" ")}
          />
          {points.map((p, i) => (
            <circle
              key={p.id}
              cx={x(i)}
              cy={y(p.overall)}
              r="5"
              fill="white"
              stroke="#f97316"
              strokeWidth="2.5"
            >
              <title>
                {new Date(p.endedAt).toLocaleDateString()}: {p.overall}/10
              </title>
            </circle>
          ))}
        </svg>
      </Card>
      <Card title="All sessions">
        <ul className="divide-y divide-stone-100">
          {sessions.map((s) => (
            <li key={s.id}>
              <button
                className="flex w-full items-center gap-4 py-3 text-left hover:bg-stone-50"
                onClick={() => onOpen(s.id)}
              >
                <span
                  className={`w-10 text-center text-lg font-bold ${scoreColor(s.overall)}`}
                >
                  {s.overall}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{s.headline}</span>
                  <span className="text-xs text-stone-400">
                    {new Date(s.endedAt).toLocaleString()} ·{" "}
                    {focusLabel(s.focus)} · {s.answers} answers
                  </span>
                </span>
                <span className="text-xs text-orange-600">Open →</span>
              </button>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------- sidebars

type PanelProps = { state: InterviewState; agent: AgentHandle; run: Run };

function SetupCard({ state, agent, run }: PanelProps) {
  const [role, setRole] = useState(state.targetRole);
  const [jd, setJd] = useState(state.jobDescription);
  const [showJd, setShowJd] = useState(false);
  useEffect(() => {
    setRole(state.targetRole);
  }, [state.targetRole]);
  useEffect(() => {
    setJd(state.jobDescription);
  }, [state.jobDescription]);

  return (
    <Card title="Interview setup">
      <label htmlFor="role" className={label}>
        Target role
      </label>
      <input
        id="role"
        className={input}
        value={role}
        onChange={(e) => setRole(e.target.value)}
        onBlur={() =>
          role.trim() &&
          role !== state.targetRole &&
          run(() => agent.stub.updateProfile({ targetRole: role }))
        }
      />
      <span className={`${label} mt-4`}>Focus</span>
      <div className="grid grid-cols-2 gap-1.5">
        {FOCUS_OPTIONS.map((f) => (
          <button
            key={f.id}
            title={f.hint}
            aria-pressed={state.focus === f.id}
            onClick={() => run(() => agent.stub.updateProfile({ focus: f.id }))}
            className={`rounded-lg border px-2 py-1.5 text-xs font-medium transition ${
              state.focus === f.id
                ? "border-orange-400 bg-orange-50 text-orange-700"
                : "border-stone-200 text-stone-600 hover:bg-stone-50"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>
      <button
        className="mt-4 text-xs font-medium text-orange-700 hover:underline"
        onClick={() => setShowJd(!showJd)}
      >
        {showJd
          ? "Hide job description"
          : state.jobDescription
            ? "✓ Job description added · edit"
            : "+ Add a job description"}
      </button>
      {showJd && (
        <>
          <textarea
            aria-label="Job description"
            className={`${input} mt-2 h-32 resize-none`}
            placeholder="Paste the job description. Questions get tailored to it."
            value={jd}
            onChange={(e) => setJd(e.target.value)}
          />
          <button
            className={`${btnGhost} mt-2 w-full`}
            onClick={async () => {
              if (
                await run(() =>
                  agent.stub.updateProfile({ jobDescription: jd })
                )
              )
                setShowJd(false);
            }}
          >
            Save job description
          </button>
        </>
      )}
    </Card>
  );
}

function ProjectsCard({ state, agent, run }: PanelProps) {
  const [mode, setMode] = useState<"github" | "paste">("github");
  const [username, setUsername] = useState(
    () => localStorage.getItem("mockloop-gh") ?? ""
  );
  const [repos, setRepos] = useState<GithubRepo[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [value, setValue] = useState("");
  const [loading, setLoading] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const have = new Set(state.projects.map((p) => p.url));
  const room = MAX_PROJECTS - state.projects.length;

  const loadRepos = async () => {
    setLoading("Loading repos…");
    setNote(null);
    localStorage.setItem("mockloop-gh", username.trim());
    await run(async () => {
      setRepos(
        (await browserRepos(username)) ??
          (await agent.stub.listGithubRepos(username))
      );
      setPicked(new Set());
    });
    setLoading(null);
  };

  const addPicked = async () => {
    const urls = [...picked];
    setLoading(`Reading ${urls.length} README${urls.length > 1 ? "s" : ""}…`);
    await run(async () => {
      const items = await Promise.all(
        urls.map(async (url) => ({ url, readme: await browserReadme(url) }))
      );
      const r = await agent.stub.addProjects(items);
      setPicked(new Set());
      setNote(
        r.failed.length
          ? `Added ${r.added}. Skipped: ${r.failed.map((f) => `${f.input.split("/").pop()} (${f.error})`).join("; ")}`
          : `Added ${r.added} project${r.added === 1 ? "" : "s"}.`
      );
    });
    setLoading(null);
  };

  return (
    <Card
      title={`Your projects (${state.projects.length}/${MAX_PROJECTS})`}
      action={
        <div className="flex rounded-lg bg-stone-100 p-0.5 text-[11px] font-medium">
          {(["github", "paste"] as const).map((m) => (
            <button
              key={m}
              onClick={() => setMode(m)}
              className={`rounded-md px-2 py-0.5 ${mode === m ? "bg-white shadow-sm" : "text-stone-500"}`}
            >
              {m === "github" ? "GitHub" : "Paste"}
            </button>
          ))}
        </div>
      }
    >
      {mode === "github" ? (
        <>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              loadRepos();
            }}
          >
            <input
              aria-label="GitHub username"
              className={input}
              placeholder="GitHub username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              disabled={!!loading}
            />
            <button
              className={btnGhost}
              disabled={!!loading || !username.trim()}
            >
              Load
            </button>
          </form>
          {repos && (
            <div className="mt-3">
              <div className="max-h-56 space-y-1 overflow-y-auto pr-1">
                {repos.length === 0 && (
                  <p className="text-xs text-stone-500">
                    No public repos found.
                  </p>
                )}
                {repos.map((r) => {
                  const added = have.has(r.url);
                  const on = picked.has(r.url);
                  return (
                    <label
                      key={r.url}
                      className={`flex cursor-pointer gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-stone-50 ${added ? "opacity-50" : ""}`}
                    >
                      <input
                        type="checkbox"
                        aria-label={r.name}
                        className="mt-0.5 accent-orange-500"
                        disabled={added || (!on && picked.size >= room)}
                        checked={added || on}
                        onChange={() => {
                          const next = new Set(picked);
                          if (on) next.delete(r.url);
                          else next.add(r.url);
                          setPicked(next);
                        }}
                      />
                      <span className="min-w-0">
                        <span className="font-medium text-stone-800">
                          {r.name}
                        </span>
                        {r.language && (
                          <span className="ml-1 text-stone-400">
                            · {r.language}
                          </span>
                        )}
                        {r.description && (
                          <span className="block truncate text-stone-500">
                            {r.description}
                          </span>
                        )}
                      </span>
                    </label>
                  );
                })}
              </div>
              <button
                className={`${btnPrimary} mt-2 w-full`}
                disabled={!picked.size || !!loading}
                onClick={addPicked}
              >
                Add {picked.size || ""} selected
              </button>
            </div>
          )}
        </>
      ) : (
        <form
          className="flex gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            setLoading("Reading…");
            setNote(null);
            if (
              await run(async () =>
                agent.stub.addProject(value, await browserReadme(value))
              )
            )
              setValue("");
            setLoading(null);
          }}
        >
          <input
            aria-label="Repo URL or description"
            className={input}
            placeholder="github.com/you/repo or a description"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            disabled={!!loading}
          />
          <button className={btnGhost} disabled={!!loading || !value.trim()}>
            Add
          </button>
        </form>
      )}

      {loading && (
        <p className="mt-2 flex items-center gap-2 text-xs text-stone-500">
          <Spinner small /> {loading}
        </p>
      )}
      {note && (
        <p className="mt-2 text-xs text-stone-600" data-testid="project-note">
          {note}
        </p>
      )}

      {state.projects.length > 0 && (
        <ul
          className="mt-4 space-y-2 border-t border-stone-100 pt-3"
          data-testid="projects"
        >
          {state.projects.map((p) => (
            <li
              key={p.id}
              className="group rounded-lg bg-stone-50 p-2.5 text-sm"
            >
              <div className="flex items-center justify-between gap-2">
                {p.url ? (
                  <a
                    className="truncate font-medium hover:underline"
                    href={p.url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {p.name}
                  </a>
                ) : (
                  <span className="truncate font-medium">{p.name}</span>
                )}
                <button
                  aria-label={`Remove ${p.name}`}
                  className="text-xs text-stone-400 opacity-0 transition hover:text-rose-600 focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
                  onClick={() => run(() => agent.stub.removeProject(p.id))}
                >
                  remove
                </button>
              </div>
              <p className="mt-1 line-clamp-3 text-xs leading-relaxed text-stone-500">
                {p.summary}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function DrillCard({
  state,
  agent,
  run,
  onPractice
}: PanelProps & { onPractice: (q: string) => void }) {
  const [hour, setHour] = useState(state.dailyDrill.localHour ?? 8);
  const [loading, setLoading] = useState(false);
  return (
    <Card
      title="Today's drill"
      action={
        <button
          className="text-xs font-medium text-orange-700 hover:underline disabled:opacity-40"
          disabled={loading}
          onClick={async () => {
            setLoading(true);
            await run(() => agent.stub.drillNow());
            setLoading(false);
          }}
        >
          {loading ? "building…" : "↻ new"}
        </button>
      }
    >
      {state.drill?.questions.length ? (
        <ol className="space-y-1" data-testid="drill">
          {state.drill.questions.map((q, i) => (
            <li key={q}>
              <button
                className="group flex w-full gap-2 rounded-lg p-1.5 text-left text-sm hover:bg-orange-50"
                onClick={() => onPractice(q)}
                title="Practice this question"
              >
                <span className="text-xs font-semibold text-stone-400">
                  {i + 1}
                </span>
                <span className="flex-1 leading-snug">{q}</span>
                <span className="text-xs text-orange-500 opacity-0 group-hover:opacity-100">
                  ▶
                </span>
              </button>
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-sm text-stone-500">
          After your first graded interview, 5 questions aimed at your weakest
          topics show up here.
        </p>
      )}
      <label className="mt-3 flex items-center gap-2 border-t border-stone-100 pt-3 text-xs text-stone-600">
        <input
          type="checkbox"
          className="accent-orange-500"
          checked={state.dailyDrill.enabled}
          onChange={(e) =>
            run(() =>
              agent.stub.setDailyDrill(
                e.target.checked,
                hour,
                new Date().getTimezoneOffset()
              )
            )
          }
        />
        New drill every day at
        <select
          aria-label="Drill hour"
          className="rounded border border-stone-300 bg-white px-1 py-0.5"
          value={hour}
          onChange={(e) => setHour(Number(e.target.value))}
          disabled={state.dailyDrill.enabled}
        >
          {Array.from({ length: 24 }, (_, h) => (
            <option key={h} value={h}>
              {String(h).padStart(2, "0")}:00
            </option>
          ))}
        </select>
      </label>
    </Card>
  );
}

function MemoryCard({ state, agent, run }: PanelProps) {
  const [confirming, setConfirming] = useState(false);
  const topics = Object.entries(state.topics).sort(
    (a, b) => a[1].score - b[1].score
  );
  return (
    <Card
      title="Skill memory"
      action={
        (topics.length > 0 || state.sessions.length > 0) &&
        (confirming ? (
          <span className="flex gap-2 text-xs">
            <button
              className="font-medium text-rose-600"
              onClick={async () => {
                await run(() => agent.stub.resetMemory());
                setConfirming(false);
              }}
            >
              forget all?
            </button>
            <button
              className="text-stone-400"
              onClick={() => setConfirming(false)}
            >
              cancel
            </button>
          </span>
        ) : (
          <button
            className="text-xs text-stone-400 hover:text-rose-500"
            onClick={() => setConfirming(true)}
          >
            reset
          </button>
        ))
      }
    >
      {topics.length === 0 ? (
        <p className="text-sm text-stone-500">
          Every graded answer updates a score per topic. The weakest ones get
          asked first next time.
        </p>
      ) : (
        <ul className="space-y-2.5" data-testid="topics">
          {topics.map(([t, s]) => (
            <li key={t} className="text-sm">
              <div className="flex justify-between gap-2">
                <span className="truncate">
                  {t.startsWith("project:") && (
                    <span className="mr-1 rounded bg-stone-100 px-1 text-[10px] text-stone-500">
                      repo
                    </span>
                  )}
                  {topicLabel(t)}
                </span>
                <span className="shrink-0 text-xs text-stone-500">
                  <b className={scoreColor(s.score)}>{s.score}</b> ·{" "}
                  {s.attempts}×
                </span>
              </div>
              <div className="mt-1 h-1.5 rounded-full bg-stone-100">
                <div
                  className={`h-full rounded-full ${scoreBg(s.score)}`}
                  style={{ width: `${s.score * 10}%` }}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- icons

function MicIcon({ size = 22 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden
    >
      <path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z" />
    </svg>
  );
}

function Spinner({ small }: { small?: boolean }) {
  return (
    <span
      className={`inline-block animate-spin rounded-full border-2 border-current border-t-transparent ${small ? "h-3 w-3" : "h-5 w-5"}`}
    />
  );
}

function TypingDots() {
  return (
    <span className="inline-flex gap-1">
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="h-1.5 w-1.5 animate-bounce rounded-full bg-stone-400"
          style={{ animationDelay: `${i * 0.15}s` }}
        />
      ))}
    </span>
  );
}
