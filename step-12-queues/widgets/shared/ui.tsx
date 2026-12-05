/** The states every widget shows the same way: loading, an error from the tool, no data, no host. */
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Phase } from "./app";

export function mount(element: ReactNode) {
  const root = document.getElementById("root");
  if (root) createRoot(root).render(element);
}

export function Loading({ label, lines = 6 }: { label: string; lines?: number }) {
  return (
    <div role="status" aria-live="polite">
      <span className="visually-hidden">{label}</span>
      <div className="skeleton" aria-hidden="true">
        {Array.from({ length: lines }, (_, i) => (
          <span key={i} />
        ))}
      </div>
    </div>
  );
}

export function Problem({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="notice error" role="alert">
      <strong>{title}</strong> {children}
    </div>
  );
}

/**
 * Everything but "ready": what the screen shows before or instead of its data.
 * `noun` names the data ("orders", "sales") in the messages.
 */
export function NotReady<T>({ phase, noun }: { phase: Exclude<Phase<T>, { kind: "ready" }>; noun: string }) {
  switch (phase.kind) {
    case "connecting":
    case "waiting":
      return <Loading label={`Loading ${noun}…`} />;
    case "failed":
      return <Problem title="Couldn't load this.">{phase.message}</Problem>;
    case "unreadable":
      return (
        <Problem title="This screen couldn't read the answer.">
          The answer is in the chat as text. Ask again to see it here.
        </Problem>
      );
    case "cancelled":
      return <div className="notice info">The request was stopped before it finished. Ask again to see the {noun}.</div>;
    case "offline":
      return (
        <div className="notice info">
          This screen shows Stockroom's {noun} inside a chat app that supports MCP Apps, such as Claude or ChatGPT.
        </div>
      );
  }
}
