"use client";

import { useOptimistic, useTransition } from "react";
import { setAssignedTaskDone } from "../actions";
import { CheckCircleIcon } from "./icons";

export type AssignedTaskView = {
  id: string;
  title: string;
  note: string | null;
  deadlineLabel: string | null;
  done: boolean;
};

/**
 * The signed-in user's admin-assigned tasks — a standalone list, separate from
 * their own weekly goals and NOT counted in their week percent. Golden-bordered
 * to set it apart. Each task can be checked off by the assignee.
 *
 * Deliberately a light "sticky note" in both themes (like SubmitReminder), so
 * the tint is opaque rather than alpha-blended — over the dark canvas a
 * translucent cream turns muddy khaki. Text inside therefore uses fixed dark
 * tones, not `text-ink`, which flips to near-white in the dark theme.
 */
export function AssignedTasks({ tasks }: { tasks: AssignedTaskView[] }) {
  if (tasks.length === 0) return null;
  // No header of its own — the "Assigned by leadership" section headline
  // above carries the framing.
  return (
    <div className="border-t border-amber-300 py-4">
      <ul className="flex flex-col gap-1.5">
        {tasks.map((t) => (
          <AssignedRow key={t.id} task={t} />
        ))}
      </ul>
    </div>
  );
}

function AssignedRow({ task }: { task: AssignedTaskView }) {
  const [, startTransition] = useTransition();
  const [done, applyDone] = useOptimistic(
    task.done,
    (_s: boolean, next: boolean) => next,
  );

  function toggle() {
    const next = !done;
    startTransition(async () => {
      applyDone(next);
      await setAssignedTaskDone(task.id, next);
    });
  }

  return (
    <li className="flex items-start gap-2 text-sm">
      <button
        type="button"
        onClick={toggle}
        aria-label={done ? "Mark not done" : "Mark done"}
        title={done ? "Mark not done" : "Mark done"}
        className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition ${
          done
            ? "border-amber-500 bg-amber-500 text-white"
            : "border-amber-400 text-transparent hover:bg-amber-100"
        }`}
      >
        <CheckCircleIcon className="h-4 w-4" />
      </button>
      <span className="min-w-0 flex-1">
        <span
          className={`break-words transition-colors ${
            done ? "text-amber-700/60 line-through" : "text-amber-950"
          }`}
        >
          {task.title}
        </span>
        {task.deadlineLabel && (
          <span className="ml-2 whitespace-nowrap text-xs font-medium text-amber-700">
            Due {task.deadlineLabel}
          </span>
        )}
        {task.note && (
          <span className="mt-0.5 block break-words text-xs text-amber-700/70">
            {task.note}
          </span>
        )}
      </span>
    </li>
  );
}
