"use client";
/**
 * Learner mode (ARCHITECTURE section on the teacher agent): a chat-like lesson flow with quiz cards
 * and a progress view. Every turn is a `lesson` artifact the agent saved; the page only sends
 * learner events (`start`, `answer`, `next`) as tasks and reads the artifacts back.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpenCheck, CheckCircle2, CircleHelp, GraduationCap, Send, XCircle } from "lucide-react";
import { toast } from "sonner";
import { dateShort } from "@/lib/format";
import { api, ApiError } from "@/lib/api";
import type { Artifact, HireDetail, LearningPlan, LessonTurn, QuizQuestion } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/misc";
import { ErrorState } from "@/components/ui/states";
import { LearningPlanView, Markdown, parseContent } from "@/components/kz/artifacts";
import { cn } from "@/lib/utils";

type Answer = { questionId: string; choiceIndex: number };

function Confidence({ turn }: { turn: LessonTurn }) {
  if (!turn.confidence) return null;
  const tone = turn.confidence === "high" ? "success" : turn.confidence === "medium" ? "warning" : "danger";
  return (
    <div className="mt-3 space-y-1.5 rounded-lg border border-border bg-surface-2 px-3 py-2 text-xs text-fg-muted">
      <p className="flex items-center gap-2"><Badge tone={tone}>Confidence: {turn.confidence}</Badge>{turn.uncertainty && <span>{turn.uncertainty}</span>}</p>
      {turn.sources && turn.sources.length > 0 && (
        <p>Sources: {turn.sources.map((s, i) => <span key={s.url}>{i > 0 && ", "}<a href={s.url} target="_blank" rel="noopener noreferrer nofollow" className="text-accent-text underline underline-offset-2">{s.title}</a></span>)}</p>
      )}
    </div>
  );
}

function MentorBubble({ turn, answered }: { turn: LessonTurn; answered?: Answer[] }) {
  const fb = turn.feedback;
  return (
    <div className="flex gap-3" data-testid="lesson-turn" data-turn-type={turn.type}>
      <span className="mt-1 flex size-8 shrink-0 items-center justify-center rounded-full border border-accent-border bg-accent-soft text-accent-text"><GraduationCap className="size-4" /></span>
      <div className="min-w-0 flex-1 rounded-xl rounded-tl-sm border border-border bg-surface p-4 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-md font-semibold text-fg">{turn.title}</h3>
          {turn.module && <Badge tone="outline">{turn.module}</Badge>}
          <Badge tone="neutral">{turn.type === "diagnostic" ? "Diagnostic" : turn.type === "feedback" ? "Feedback" : turn.type === "review" ? "Review" : turn.type === "quiz" ? "Quiz" : "Lesson"}</Badge>
        </div>
        {turn.body && <div className="mt-2"><Markdown>{turn.body}</Markdown></div>}
        {turn.example && <div className="mt-3"><p className="mb-1 text-xs font-medium uppercase tracking-wide text-fg-subtle">Worked example</p><Markdown>{turn.example}</Markdown></div>}
        {fb && (
          <div className="mt-3 rounded-lg border border-border bg-surface-2 p-3 text-sm" data-testid="feedback">
            <p className="font-medium text-fg">{fb.correct} of {fb.total} correct</p>
            {fb.misconceptions.length > 0 && <ul className="mt-1 list-disc pl-5 text-fg-muted">{fb.misconceptions.map((m, i) => <li key={i}>{m}</li>)}</ul>}
            {fb.reteach && <p className="mt-2 text-fg-muted"><strong className="text-fg">Let&apos;s look again: </strong>{fb.reteach}</p>}
          </div>
        )}
        {turn.nextReview && turn.nextReview.length > 0 && (
          <p className="mt-3 text-xs text-fg-subtle">Scheduled for spaced review: {turn.nextReview.map((r) => `${r.topic} (${r.dueAt})`).join("; ")}</p>
        )}
        <Confidence turn={turn} />
        {answered && answered.length > 0 && <p className="sr-only">Answered</p>}
      </div>
    </div>
  );
}

function QuizCard({ questions, busy, onSubmit }: { questions: QuizQuestion[]; busy: boolean; onSubmit: (a: Answer[]) => void }) {
  const [picked, setPicked] = useState<Record<string, number>>({});
  const ready = questions.every((q) => picked[q.id] !== undefined);
  return (
    <form
      className="ml-11 space-y-4 rounded-xl border border-accent-border bg-accent-soft/40 p-4" data-testid="quiz-card"
      onSubmit={(e: FormEvent) => { e.preventDefault(); if (ready) onSubmit(questions.map((q) => ({ questionId: q.id, choiceIndex: picked[q.id]! }))); }}
    >
      <p className="flex items-center gap-2 text-sm font-semibold text-fg"><CircleHelp className="size-4 text-accent-text" />Quick check</p>
      {questions.map((q, qi) => (
        <fieldset key={q.id} className="space-y-2">
          <legend className="text-sm font-medium text-fg">{qi + 1}. {q.prompt}</legend>
          {q.choices.map((c, ci) => (
            <label key={ci} className={cn("flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-sm transition-colors", picked[q.id] === ci ? "border-accent bg-surface text-fg" : "border-border bg-surface text-fg-muted hover:border-border-strong")}>
              <input type="radio" name={q.id} className="mt-1 accent-[var(--accent)]" checked={picked[q.id] === ci} onChange={() => setPicked((p) => ({ ...p, [q.id]: ci }))} />
              <span>{c}</span>
            </label>
          ))}
        </fieldset>
      ))}
      <Button type="submit" variant="primary" size="sm" disabled={!ready} loading={busy}><Send className="size-3.5" />Submit answers</Button>
    </form>
  );
}

function StartForm({ onStart, busy }: { onStart: (v: { skill: string; goal: string; hoursPerWeek: number }) => void; busy: boolean }) {
  const [skill, setSkill] = useState("");
  const [goal, setGoal] = useState("");
  const [hours, setHours] = useState("3");
  return (
    <Card>
      <CardHeader title="Start learning" description="Tell the teacher what you want to learn. It begins with a short diagnostic, then builds a plan around what you already know." />
      <form className="grid gap-4 px-5 pb-5 sm:grid-cols-2" data-testid="learner-start" onSubmit={(e) => { e.preventDefault(); if (skill.trim() && goal.trim()) onStart({ skill: skill.trim(), goal: goal.trim(), hoursPerWeek: Math.max(1, Math.min(40, Number(hours) || 3)) }); }}>
        <Field label="Skill or subject"><Input value={skill} onChange={(e) => setSkill(e.target.value)} placeholder="SQL for analysis" maxLength={120} required /></Field>
        <Field label="Hours a week"><Input type="number" min={1} max={40} value={hours} onChange={(e) => setHours(e.target.value)} /></Field>
        <Field label="What do you want to be able to do?" className="sm:col-span-2"><Input value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="Write the reports my team asks for without help" maxLength={240} required /></Field>
        <div className="sm:col-span-2"><Button type="submit" variant="primary" loading={busy} disabled={!skill.trim() || !goal.trim()}><BookOpenCheck className="size-4" />Begin diagnostic</Button></div>
      </form>
    </Card>
  );
}

export function LearnerMode({ hire }: { hire: HireDetail }) {
  const qc = useQueryClient();
  const [waitingFor, setWaitingFor] = useState<number | null>(null);
  const [answers, setAnswers] = useState<Record<string, Answer[]>>({});
  const tail = useRef<HTMLDivElement>(null);

  const lessonsQ = useQuery({ queryKey: ["artifacts", "hire", hire.id, "lesson"], queryFn: () => api.artifacts.forHire(hire.id, "lesson"), refetchInterval: waitingFor === null ? false : 1500 });
  const planQ = useQuery({ queryKey: ["artifacts", "hire", hire.id, "learning-plan"], queryFn: () => api.artifacts.forHire(hire.id, "learning-plan"), refetchInterval: waitingFor === null ? false : 1500 });

  const turns = useMemo(() => {
    const items = [...(lessonsQ.data ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return items.map((a) => ({ artifact: a, turn: parseContent<LessonTurn>(a) })).filter((t): t is { artifact: Artifact; turn: LessonTurn } => !!t.turn);
  }, [lessonsQ.data]);
  const plan = useMemo(() => {
    const latest = [...(planQ.data ?? [])].sort((a, b) => b.version - a.version || b.createdAt.localeCompare(a.createdAt))[0];
    return latest ? parseContent<LearningPlan>(latest) : null;
  }, [planQ.data]);

  // A new mentor turn arrived: stop waiting.
  useEffect(() => { if (waitingFor !== null && turns.length > waitingFor) setWaitingFor(null); }, [turns.length, waitingFor]);
  // Give up after a minute rather than spinning forever.
  useEffect(() => {
    if (waitingFor === null) return;
    const t = setTimeout(() => { setWaitingFor(null); toast.error("The teacher is taking longer than usual. Check the run on the Runs tab."); }, 60_000);
    return () => clearTimeout(t);
  }, [waitingFor]);
  useEffect(() => { tail.current?.scrollIntoView({ block: "end", behavior: "smooth" }); }, [turns.length, waitingFor]);

  const send = useMutation({
    mutationFn: (v: { title: string; input: Record<string, unknown> }) => api.hires.assign(hire.id, { title: v.title, input: { mode: "learner", ...v.input } }),
    onMutate: () => setWaitingFor(turns.length),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["tasks"] }); qc.invalidateQueries({ queryKey: ["artifacts", "hire", hire.id] }); },
    onError: (e: Error) => { setWaitingFor(null); toast.error(e instanceof ApiError ? e.message : "Couldn't reach the teacher"); },
  });
  const waiting = waitingFor !== null || send.isPending;

  if (lessonsQ.isLoading) return <Skeleton className="h-64 w-full" />;
  if (lessonsQ.isError) return <ErrorState error={lessonsQ.error} onRetry={() => lessonsQ.refetch()} />;

  const last = turns[turns.length - 1];
  const open = last && !waiting && last.turn.questions?.length && last.turn.type !== "feedback" ? last : null;
  const started = turns.length > 0 || !!plan;

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]" data-testid="learner-mode">
      <div className="min-w-0 space-y-4">
        {!started && !waiting && <StartForm busy={send.isPending} onStart={(v) => send.mutate({ title: `Learn: ${v.skill}`, input: { event: "start", ...v } })} />}
        {turns.map(({ artifact, turn }) => <MentorBubble key={artifact.id} turn={turn} answered={answers[artifact.id]} />)}
        {waiting && (
          <div className="flex items-center gap-3 text-sm text-fg-subtle" role="status" aria-live="polite" data-testid="teacher-typing">
            <span className="flex size-8 items-center justify-center rounded-full border border-border bg-surface-2"><GraduationCap className="size-4" /></span>
            <span className="inline-flex gap-1"><span className="size-1.5 animate-pulse rounded-full bg-fg-faint" /><span className="size-1.5 animate-pulse rounded-full bg-fg-faint [animation-delay:150ms]" /><span className="size-1.5 animate-pulse rounded-full bg-fg-faint [animation-delay:300ms]" /></span>
            <span>Preparing the next step</span>
          </div>
        )}
        {open && (
          <QuizCard
            key={open.artifact.id} questions={open.turn.questions!} busy={send.isPending}
            onSubmit={(a) => { setAnswers((m) => ({ ...m, [open.artifact.id]: a })); send.mutate({ title: `Answers: ${open.turn.title}`.slice(0, 200), input: { event: "answer", skill: plan?.skill, quiz: { questions: open.turn.questions }, answers: a } }); }}
          />
        )}
        {last && !waiting && !open && (
          <div className="ml-11 flex flex-wrap items-center gap-3">
            <Button variant="primary" size="sm" onClick={() => send.mutate({ title: "Next lesson", input: { event: "next", skill: plan?.skill, goal: plan?.goal } })} data-testid="next-lesson"><CheckCircle2 className="size-3.5" />Next lesson</Button>
            <span className="text-xs text-fg-subtle">{last.turn.type === "feedback" ? "Weak spots come back later as spaced review." : "Ready when you are."}</span>
          </div>
        )}
        <div ref={tail} />
      </div>

      <aside className="space-y-4" aria-label="Progress">
        <Card>
          <CardHeader title="Your learning plan" description={plan ? `Updated ${plan.updatedAt ? dateShort(plan.updatedAt) : "today"}` : "Created after your diagnostic"} />
          <div className="px-5 pb-5">
            {plan ? <LearningPlanView plan={plan} /> : <p className="flex items-center gap-2 text-sm text-fg-subtle"><XCircle className="size-4" />No plan yet.</p>}
          </div>
        </Card>
        <p className="px-1 text-xs text-fg-subtle">The teacher states how sure it is and cites sources. If something looks wrong, tell it and check the source.</p>
      </aside>
    </div>
  );
}
