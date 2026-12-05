/**
 * The connection every Stockroom widget makes to the host, with the standard
 * @modelcontextprotocol/ext-apps React hooks only (nothing Claude- or
 * ChatGPT-specific, so the same page works in both):
 *
 * - the tool's result arrives through ontoolresult and becomes the screen's
 *   data, after its shape is checked;
 * - the host's theme, colors, fonts and locale arrive through the host context
 *   and follow it when the user switches theme;
 * - calls back to the server (the next page, an order's lines, recording an
 *   order) go through the host with app.callServerTool, which sends them to
 *   /mcp with the user's own token, so the server checks the caller's company
 *   again for each one. The page itself can reach nothing but the host.
 */
import type { App, McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useCallback, useEffect, useState } from "react";
import { textOf } from "./read";

/** Where the screen is: each widget renders every one of these. */
export type Phase<T> =
  | { kind: "connecting" }
  /** Connected; the tool is still running (its input may have arrived). */
  | { kind: "waiting" }
  | { kind: "ready"; data: T }
  /** The tool returned an error: its text says what went wrong and what to do. */
  | { kind: "failed"; message: string }
  /** The result had no data this screen understands; the text answer in the chat still has it. */
  | { kind: "unreadable" }
  | { kind: "cancelled" }
  /** The page couldn't connect to a host at all (opened on its own, or the host refused it). */
  | { kind: "offline" };

export type CallResult = { ok: true; data: unknown; text: string } | { ok: false; message: string };

type ToolResult = Parameters<NonNullable<App["ontoolresult"]>>[0];

export function phaseOf<T>(result: ToolResult, read: (structured: unknown) => T | null): Phase<T> {
  if (result.isError) return { kind: "failed", message: textOf(result.content) || "The tool couldn't answer. Try asking again." };
  const data = read(result.structuredContent);
  return data === null ? { kind: "unreadable" } : { kind: "ready", data };
}

export interface Stockroom<T> {
  app: App | null;
  phase: Phase<T>;
  /** Replaces the screen's data, after a call back to the server. */
  setData: (data: T) => void;
  host: McpUiHostContext | undefined;
  /** Whether this host lets the page call the server's tools (MCP Apps "serverTools"). */
  canCallTools: boolean;
  /** Whether this host accepts context for the model from the page ("updateModelContext"). */
  canTellModel: boolean;
  callTool: (name: string, args: Record<string, unknown>) => Promise<CallResult>;
  /** Tells the model, without a chat message, what the user did in the page. */
  tellModel: (text: string) => Promise<void>;
}

export function useStockroom<T>(name: string, read: (structured: unknown) => T | null): Stockroom<T> {
  const [phase, setPhase] = useState<Phase<T>>({ kind: "connecting" });
  const [host, setHost] = useState<McpUiHostContext | undefined>();
  const { app, isConnected, error } = useApp({
    appInfo: { name: `stockroom-${name}`, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    // Handlers go in before the connection: the result can arrive right after it.
    onAppCreated: (created) => {
      created.ontoolinput = () => setPhase((now) => (now.kind === "connecting" ? { kind: "waiting" } : now));
      created.ontoolresult = (result) => setPhase(phaseOf(result, read));
      created.ontoolcancelled = () => setPhase((now) => (now.kind === "ready" ? now : { kind: "cancelled" }));
      created.onhostcontextchanged = (change) => setHost((before) => ({ ...before, ...change }));
    },
  });

  useEffect(() => {
    if (!isConnected || !app) return;
    setHost((before) => ({ ...app.getHostContext(), ...before }));
    setPhase((now) => (now.kind === "connecting" ? { kind: "waiting" } : now));
  }, [isConnected, app]);
  useEffect(() => {
    if (error) setPhase((now) => (now.kind === "ready" ? now : { kind: "offline" }));
  }, [error]);

  // The host's theme (data-theme on <html>), its CSS variables and its fonts.
  useHostStyles(app, app?.getHostContext());

  // Keep clear of notches and the chat's composer when the host says where they are.
  useEffect(() => {
    const inset = host?.safeAreaInsets;
    const root = document.getElementById("root");
    if (!root || !inset) return;
    root.style.paddingTop = `${14 + inset.top}px`;
    root.style.paddingRight = `${16 + inset.right}px`;
    root.style.paddingBottom = `${16 + inset.bottom}px`;
    root.style.paddingLeft = `${16 + inset.left}px`;
  }, [host?.safeAreaInsets]);

  const capabilities = isConnected ? app?.getHostCapabilities() : undefined;

  const callTool = useCallback(
    async (tool: string, args: Record<string, unknown>): Promise<CallResult> => {
      if (!app) return { ok: false, message: "This screen isn't connected to the chat." };
      try {
        const result = await app.callServerTool({ name: tool, arguments: args });
        const said = textOf(result.content);
        if (result.isError) return { ok: false, message: said || "The server couldn't do that. Try again." };
        return { ok: true, data: result.structuredContent, text: said };
      } catch {
        return { ok: false, message: "The chat app couldn't reach Stockroom just now. Try again in a moment." };
      }
    },
    [app],
  );

  const tellModel = useCallback(
    async (said: string) => {
      if (!app || !app.getHostCapabilities()?.updateModelContext) return;
      await app.updateModelContext({ content: [{ type: "text", text: said }] }).catch(() => {});
    },
    [app],
  );

  const setData = useCallback((data: T) => setPhase({ kind: "ready", data }), []);

  return {
    app,
    phase,
    setData,
    host,
    canCallTools: Boolean(capabilities?.serverTools),
    canTellModel: Boolean(capabilities?.updateModelContext),
    callTool,
    tellModel,
  };
}

/** Whether the host offers a full-screen mode, and a way to switch in and out of it. */
export function useFullscreen(app: App | null, host: McpUiHostContext | undefined) {
  const available = Boolean(host?.availableDisplayModes?.includes("fullscreen"));
  const fullscreen = host?.displayMode === "fullscreen";
  const toggle = useCallback(() => {
    void app?.requestDisplayMode({ mode: fullscreen ? "inline" : "fullscreen" }).catch(() => {});
  }, [app, fullscreen]);
  return { available, fullscreen, toggle };
}
