import { useCallback, useEffect, useRef, useState } from "react";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import type { UIMessage } from "ai";
import type {
  Focus,
  InterviewAgent,
  InterviewState,
  Scorecard
} from "./server";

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

const card = "rounded-2xl border border-stone-200 bg-white p-4 shadow-sm";
const btn =
  "rounded-lg px-3 py-1.5 text-sm font-medium transition disabled:opacity-40 disabled:cursor-not-allowed";
const btnPrimary = `${btn} bg-orange-500 text-white hover:bg-orange-600`;
const btnGhost = `${btn} border border-stone-300 text-stone-700 hover:bg-stone-100`;
const input =
  "w-full rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm outline-none focus:border-orange-400";

// ---------------------------------------------------------------- voice

type MicState = "idle" | "recording" | "transcribing";

function useRecorder(onText: (t: string) => void) {
  const [mic, setMic] = useState<MicState>("idle");
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);

  const start = useCallback(async () => {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const r = new MediaRecorder(stream);
      chunks.current = [];
      r.ondataavailable = (e) => e.data.size && chunks.current.push(e.data);
      r.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunks.current, { type: r.mimeType });
        setMic("transcribing");
        try {
          const res = await fetch("/api/stt", {
            method: "POST",
            headers: { "content-type": r.mimeType || "audio/webm" },
            body: blob
          });
          const data = (await res.json()) as { text?: string; error?: string };
          if (!res.ok) throw new Error(data.error || `STT ${res.status}`);
          if (data.text) onText(data.text);
          else setError("Didn't catch that. Try again.");
        } catch (e) {
          setError(String(e));
        } finally {
          setMic("idle");
        }
      };
      r.start();
      rec.current = r;
      setMic("recording");
    } catch {
      setError("Microphone blocked. Allow mic access or type your answer.");
    }
  }, [onText]);

  const stop = useCallback(() => {
    if (rec.current?.state === "recording") rec.current.stop();
  }, []);

  return { mic, start, stop, error };
}

function useSpeaker(userId: string) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [speaking, setSpeaking] = useState(false);

  const cancel = useCallback(() => {
    audio.current?.pause();
    window.speechSynthesis?.cancel();
    setSpeaking(false);
  }, []);

  const speak = useCallback(
    async (text: string) => {
      cancel();
      if (!text) return;
      setSpeaking(true);
      try {
        const res = await fetch("/api/tts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text, user: userId })
        });
        if (!res.ok) throw new Error("fallback");
        const url = URL.createObjectURL(await res.blob());
        const a = new Audio(url);
        audio.current = a;
        a.onended = () => {
          setSpeaking(false);
          URL.revokeObjectURL(url);
        };
        await a.play();
      } catch {
        // No ElevenLabs key or budget used: browser voice.
        const u = new SpeechSynthesisUtterance(text);
        u.onend = () => setSpeaking(false);
        window.speechSynthesis.speak(u);
      }
    },
    [userId, cancel]
  );

  return { speak, cancel, speaking };
}

// ---------------------------------------------------------------- app

export default function App() {
  const [userId] = useState(getUserId);
  const [state, setState] = useState<InterviewState | null>(null);
  const [connected, setConnected] = useState(false);
  const [voiceOn, setVoiceOn] = useState(true);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const agent = useAgent<InterviewAgent, InterviewState>({
    agent: "InterviewAgent",
    name: userId,
    onStateUpdate: (s) => setState(s),
    onOpen: () => setConnected(true),
    onClose: () => setConnected(false),
    onMessage: (m: MessageEvent) => {
      try {
        if (JSON.parse(String(m.data)).type === "drill-ready")
          setNotice("Your daily drill is ready.");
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
  const { mic, start, stop, error: micError } = useRecorder(send);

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

  // Space bar = hold to talk (when not typing in a field).
  useEffect(() => {
    const typing = (e: KeyboardEvent) =>
      (e.target as HTMLElement)?.closest("input,textarea,select");
    const down = (e: KeyboardEvent) => {
      if (e.code === "Space" && !e.repeat && !typing(e) && mic === "idle") {
        e.preventDefault();
        cancel();
        start();
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "Space" && !typing(e)) stop();
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [mic, start, stop, cancel]);

  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Braces matter: newer Chrome returns a Promise from scrollIntoView, and
    // React would try to call a returned value as the effect's cleanup.
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const run = async (fn: () => Promise<unknown>) => {
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setNotice(String((e as Error).message ?? e));
    }
  };

  const endAndGrade = () =>
    run(async () => {
      cancel();
      await agent.stub.endSession();
      clearHistory();
    });

  // The first user turn is the "I'm ready" kickoff, not an answer.
  const userAnswers = messages.filter((m) => m.role === "user").length - 1;

  return (
    <div className="min-h-full bg-stone-50 text-stone-900">
      <header className="flex items-center justify-between border-b border-stone-200 bg-white px-6 py-3">
        <div className="flex items-center gap-3">
          <div className="grid h-8 w-8 place-items-center rounded-lg bg-orange-500 font-bold text-white">
            M
          </div>
          <div>
            <h1 className="text-lg font-semibold leading-tight">Mockloop</h1>
            <p className="text-xs text-stone-500">
              Voice mock interviews that remember your weak spots
            </p>
          </div>
        </div>
        <div className="flex items-center gap-4 text-sm">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={voiceOn}
              onChange={(e) => {
                setVoiceOn(e.target.checked);
                if (!e.target.checked) cancel();
              }}
            />
            Interviewer voice
          </label>
          <span className="flex items-center gap-1.5 text-stone-500">
            <span
              className={`h-2 w-2 rounded-full ${connected ? "bg-green-500" : "bg-stone-300"}`}
            />
            {connected ? "connected" : "connecting"}
          </span>
        </div>
      </header>

      {notice && (
        <div className="mx-6 mt-4 flex items-center justify-between rounded-lg bg-amber-50 px-4 py-2 text-sm text-amber-900">
          {notice}
          <button className="text-amber-700" onClick={() => setNotice(null)}>
            ✕
          </button>
        </div>
      )}

      <main className="mx-auto grid max-w-7xl gap-6 p-6 lg:grid-cols-[320px_1fr_340px]">
        {/* ---------------- left: setup */}
        <aside className="space-y-4">
          {state && <ProfileCard state={state} agent={agent} run={run} />}
          {state && <ProjectsCard state={state} agent={agent} run={run} />}
        </aside>

        {/* ---------------- center: interview */}
        <section className={`${card} flex min-h-[70vh] flex-col`}>
          <div className="flex items-center justify-between border-b border-stone-100 pb-3">
            <h2 className="font-semibold">Interview</h2>
            <div className="flex gap-2">
              <button
                className={btnGhost}
                disabled={!messages.length || busy}
                onClick={() => {
                  cancel();
                  clearHistory();
                }}
              >
                Discard
              </button>
              <button
                className={btnPrimary}
                disabled={userAnswers < 2 || busy}
                onClick={endAndGrade}
              >
                End &amp; grade
              </button>
            </div>
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto py-4">
            {!messages.length && (
              <div className="mx-auto max-w-md py-16 text-center text-stone-500">
                <p className="mb-1 text-stone-800">
                  Add a project or two, pick a focus, then start.
                </p>
                <p className="mb-6 text-sm">
                  Answer out loud: click the mic or hold <kbd>Space</kbd>. The
                  interviewer replies in voice and grades you when you end the
                  session.
                </p>
                <button
                  className={`${btnPrimary} px-5 py-2 text-base`}
                  disabled={!connected}
                  onClick={() => send("Hi, I'm ready. Let's begin.")}
                >
                  Start interview
                </button>
              </div>
            )}
            {messages.map((m) => (
              <div
                key={m.id}
                className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}
              >
                <div
                  className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-4 py-2 text-sm leading-relaxed ${
                    m.role === "user"
                      ? "bg-orange-500 text-white"
                      : "bg-stone-100 text-stone-900"
                  }`}
                >
                  {textOf(m) || "…"}
                </div>
              </div>
            ))}
            {status === "submitted" && (
              <div className="text-sm text-stone-400">
                Interviewer is thinking…
              </div>
            )}
            <div ref={endRef} />
          </div>

          <div className="border-t border-stone-100 pt-3">
            <div className="flex items-center gap-3">
              <button
                aria-label="Record answer"
                disabled={busy || mic === "transcribing" || !connected}
                onClick={() => {
                  if (mic === "recording") stop();
                  else {
                    cancel();
                    start();
                  }
                }}
                className={`grid h-14 w-14 shrink-0 place-items-center rounded-full text-white shadow transition disabled:opacity-40 ${
                  mic === "recording"
                    ? "animate-pulse bg-red-500"
                    : "bg-orange-500 hover:bg-orange-600"
                }`}
              >
                {mic === "transcribing" ? (
                  <span className="text-xs">…</span>
                ) : mic === "recording" ? (
                  <span className="h-4 w-4 rounded-sm bg-white" />
                ) : (
                  <MicIcon />
                )}
              </button>
              <form
                className="flex flex-1 gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  send(draft);
                  setDraft("");
                }}
              >
                <input
                  className={input}
                  placeholder={
                    mic === "recording"
                      ? "Listening… click again (or release Space) to send"
                      : mic === "transcribing"
                        ? "Transcribing…"
                        : "…or type your answer"
                  }
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  disabled={busy}
                />
                <button className={btnGhost} disabled={busy || !draft.trim()}>
                  Send
                </button>
              </form>
              {speaking && (
                <button className={btnGhost} onClick={cancel}>
                  Skip voice
                </button>
              )}
            </div>
            {micError && (
              <p className="mt-2 text-xs text-red-600">{micError}</p>
            )}
          </div>
        </section>

        {/* ---------------- right: memory */}
        <aside className="space-y-4">
          {state && <GradingCard state={state} />}
          {state?.lastScorecard && <ScorecardView c={state.lastScorecard} />}
          {state && (
            <DrillCard
              state={state}
              agent={agent}
              run={run}
              onPractice={(q) => send(`Ask me this question: ${q}`)}
            />
          )}
          {state && <MemoryCard state={state} agent={agent} run={run} />}
        </aside>
      </main>
    </div>
  );
}

// ---------------------------------------------------------------- panels

type AgentHandle = ReturnType<typeof useAgent<InterviewAgent, InterviewState>>;
type PanelProps = {
  state: InterviewState;
  agent: AgentHandle;
  run: (fn: () => Promise<unknown>) => Promise<void>;
};

function ProfileCard({ state, agent, run }: PanelProps) {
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
    <div className={card}>
      <h3 className="mb-3 font-semibold">Target</h3>
      <label htmlFor="role" className="mb-1 block text-xs text-stone-500">
        Role
      </label>
      <input
        id="role"
        className={input}
        value={role}
        onChange={(e) => setRole(e.target.value)}
        onBlur={() =>
          role !== state.targetRole &&
          run(() => agent.stub.updateProfile({ targetRole: role }))
        }
      />
      <label htmlFor="focus" className="mb-1 mt-3 block text-xs text-stone-500">
        Focus
      </label>
      <select
        id="focus"
        className={input}
        value={state.focus}
        onChange={(e) =>
          run(() =>
            agent.stub.updateProfile({ focus: e.target.value as Focus })
          )
        }
      >
        <option value="mixed">Mixed</option>
        <option value="projects">My projects (deep-dive)</option>
        <option value="behavioral">Behavioral (STAR)</option>
        <option value="system-design">System design</option>
      </select>
      <button
        className="mt-3 text-xs text-orange-600 hover:underline"
        onClick={() => setShowJd(!showJd)}
      >
        {showJd ? "Hide" : state.jobDescription ? "Edit" : "Add"} job
        description
      </button>
      {showJd && (
        <>
          <textarea
            className={`${input} mt-2 h-32`}
            placeholder="Paste the job description…"
            value={jd}
            onChange={(e) => setJd(e.target.value)}
          />
          <button
            className={`${btnGhost} mt-2`}
            onClick={() =>
              run(async () => {
                await agent.stub.updateProfile({ jobDescription: jd });
                setShowJd(false);
              })
            }
          >
            Save
          </button>
        </>
      )}
    </div>
  );
}

function ProjectsCard({ state, agent, run }: PanelProps) {
  const [value, setValue] = useState("");
  const [adding, setAdding] = useState(false);
  return (
    <div className={card}>
      <h3 className="mb-1 font-semibold">Your projects</h3>
      <p className="mb-3 text-xs text-stone-500">
        Paste a public GitHub repo URL (the README is read) or a short
        description. The interviewer will grill you on these.
      </p>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setAdding(true);
          run(async () => {
            await agent.stub.addProject(value);
            setValue("");
          }).finally(() => setAdding(false));
        }}
      >
        <input
          className={input}
          placeholder="github.com/you/repo"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          disabled={adding}
        />
        <button className={btnGhost} disabled={adding || !value.trim()}>
          {adding ? "…" : "Add"}
        </button>
      </form>
      <ul className="mt-3 space-y-2">
        {state.projects.map((p) => (
          <li key={p.id} className="rounded-lg bg-stone-50 p-2 text-sm">
            <div className="flex items-center justify-between">
              {p.url ? (
                <a
                  className="font-medium hover:underline"
                  href={p.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  {p.name}
                </a>
              ) : (
                <span className="font-medium">{p.name}</span>
              )}
              <button
                className="text-xs text-stone-400 hover:text-red-500"
                onClick={() => run(() => agent.stub.removeProject(p.id))}
              >
                remove
              </button>
            </div>
            <p className="mt-1 line-clamp-3 text-xs text-stone-500">
              {p.summary}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}

function GradingCard({ state }: { state: InterviewState }) {
  const g = state.grading;
  if (!g || g.status === "done") return null;
  return (
    <div
      className={`${card} ${g.status === "error" ? "border-red-200" : "border-orange-200"}`}
    >
      <h3 className="font-semibold">
        {g.status === "error" ? "Grading failed" : "Grading your session…"}
      </h3>
      <p className="mt-1 text-sm text-stone-500">
        {g.status === "error" ? g.error : `Cloudflare Workflow: ${g.step}`}
      </p>
      {g.status === "running" && (
        <div className="mt-3 h-1.5 overflow-hidden rounded bg-stone-100">
          <div className="h-full w-1/3 animate-pulse rounded bg-orange-400" />
        </div>
      )}
    </div>
  );
}

function ScorecardView({ c }: { c: Scorecard }) {
  return (
    <div className={card}>
      <div className="flex items-baseline justify-between">
        <h3 className="font-semibold">Last scorecard</h3>
        <span className="text-2xl font-bold text-orange-600">
          {c.overall}
          <span className="text-sm text-stone-400">/10</span>
        </span>
      </div>
      <p className="mt-1 text-sm text-stone-600">{c.headline}</p>
      {!!c.strengths.length && (
        <>
          <h4 className="mt-3 text-xs font-semibold uppercase text-green-700">
            Strengths
          </h4>
          <ul className="mt-1 list-disc space-y-1 pl-4 text-sm">
            {c.strengths.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </>
      )}
      {!!c.improvements.length && (
        <>
          <h4 className="mt-3 text-xs font-semibold uppercase text-red-700">
            Fix next time
          </h4>
          <ul className="mt-1 list-disc space-y-1 pl-4 text-sm">
            {c.improvements.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </>
      )}
      {c.rewrite.betterAnswer && (
        <details className="mt-3 text-sm">
          <summary className="cursor-pointer font-medium text-stone-700">
            A stronger answer
          </summary>
          <p className="mt-2 text-xs italic text-stone-500">
            Q: {c.rewrite.question}
          </p>
          <p className="mt-1">{c.rewrite.betterAnswer}</p>
        </details>
      )}
    </div>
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
    <div className={card}>
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">Daily drill</h3>
        <button
          className="text-xs text-orange-600 hover:underline disabled:opacity-40"
          disabled={loading}
          onClick={() => {
            setLoading(true);
            run(() => agent.stub.drillNow()).finally(() => setLoading(false));
          }}
        >
          {loading ? "building…" : "new drill"}
        </button>
      </div>
      <label className="mt-2 flex items-center gap-2 text-sm text-stone-600">
        <input
          type="checkbox"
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
        Build one every day at
        <select
          className="rounded border border-stone-300 px-1 text-sm"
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
      {state.drill ? (
        <ol className="mt-3 list-decimal space-y-2 pl-4 text-sm">
          {state.drill.questions.map((q) => (
            <li key={q}>
              {q}{" "}
              <button
                className="text-xs text-orange-600 hover:underline"
                onClick={() => onPractice(q)}
              >
                practice
              </button>
            </li>
          ))}
        </ol>
      ) : (
        <p className="mt-3 text-sm text-stone-500">
          Finish a graded session and your drill appears here, targeted at your
          weakest topics.
        </p>
      )}
    </div>
  );
}

function MemoryCard({ state, agent, run }: PanelProps) {
  const topics = Object.entries(state.topics).sort(
    (a, b) => a[1].score - b[1].score
  );
  return (
    <div className={card}>
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">What Mockloop remembers</h3>
        {(topics.length > 0 || state.sessions.length > 0) && (
          <button
            className="text-xs text-stone-400 hover:text-red-500"
            onClick={() => run(() => agent.stub.resetMemory())}
          >
            reset
          </button>
        )}
      </div>
      {topics.length === 0 ? (
        <p className="mt-2 text-sm text-stone-500">
          Nothing yet. Topic scores build up after each graded session.
        </p>
      ) : (
        <ul className="mt-3 space-y-2">
          {topics.map(([t, s]) => (
            <li key={t} className="text-sm">
              <div className="flex justify-between">
                <span>{t.replace(/^project:/, "📁 ")}</span>
                <span className="text-stone-500">
                  {s.score}/10 · {s.attempts}×
                </span>
              </div>
              <div className="mt-1 h-1.5 rounded bg-stone-100">
                <div
                  className={`h-full rounded ${s.score < 5 ? "bg-red-400" : s.score < 7.5 ? "bg-amber-400" : "bg-green-500"}`}
                  style={{ width: `${s.score * 10}%` }}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
      {state.sessions.length > 0 && (
        <>
          <h4 className="mt-4 text-xs font-semibold uppercase text-stone-500">
            Sessions
          </h4>
          <ul className="mt-1 space-y-1 text-sm">
            {state.sessions.slice(0, 6).map((s) => (
              <li key={s.id} className="flex justify-between gap-2">
                <span className="truncate text-stone-600" title={s.headline}>
                  {new Date(s.endedAt).toLocaleDateString()} · {s.headline}
                </span>
                <span className="font-medium">{s.overall}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function MicIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
      <path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z" />
    </svg>
  );
}
