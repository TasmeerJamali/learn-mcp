/**
 * A test host for the widgets (bundled into a blank page by
 * widgets.test.ts). It renders a widget page in a sandboxed frame with no
 * same-origin access, as Claude and ChatGPT do, and speaks MCP Apps to it with
 * the standard AppBridge from @modelcontextprotocol/ext-apps: it sends the
 * tool's input and result and the host's theme, passes the widget's tool calls
 * to the test (window.hostCallTool), and records everything the widget sends.
 */
import { AppBridge, PostMessageTransport, type McpUiHostCapabilities, type McpUiHostContext } from "@modelcontextprotocol/ext-apps/app-bridge";

type CallToolResult = Parameters<AppBridge["sendToolResult"]>[0];

export interface MountOptions {
  theme?: "light" | "dark";
  locale?: string;
  /** Whether the host lets the page call the server's tools (default yes). */
  serverTools?: boolean;
  /** Whether the host accepts model context from the page (default yes). */
  updateModelContext?: boolean;
  displayModes?: Array<"inline" | "fullscreen" | "pip">;
}

interface Sent {
  kind: "context" | "message" | "link" | "displayMode";
  params: unknown;
}

declare global {
  interface Window {
    testHost: TestHost;
    /** Set by the test (Playwright exposeFunction): answers the widget's tool calls. */
    hostCallTool: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
  }
}

class TestHost {
  private bridge: AppBridge | null = null;
  sent: Sent[] = [];
  calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];

  async mount(html: string, options: MountOptions = {}): Promise<void> {
    document.querySelector("iframe")?.remove();
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts allow-forms");
    frame.title = "widget";
    frame.style.cssText = "width: 760px; height: 640px; border: 0";
    document.body.append(frame);

    const capabilities: McpUiHostCapabilities = {
      ...(options.serverTools === false ? {} : { serverTools: {} }),
      ...(options.updateModelContext === false ? {} : { updateModelContext: { text: {} } }),
      message: { text: {} },
      openLinks: {},
    };
    const hostContext: McpUiHostContext = {
      theme: options.theme ?? "light",
      locale: options.locale ?? "en-US",
      timeZone: "Asia/Karachi",
      platform: "web",
      displayMode: "inline",
      availableDisplayModes: options.displayModes ?? ["inline"],
    };
    const bridge = new AppBridge(null, { name: "stockroom-test-host", version: "1.0.0" }, capabilities, { hostContext });
    bridge.oncalltool = async (params) => {
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      this.calls.push({ name: params.name, arguments: args });
      return window.hostCallTool(params.name, args);
    };
    bridge.onupdatemodelcontext = async (params) => {
      this.sent.push({ kind: "context", params });
      return {};
    };
    bridge.onmessage = async (params) => {
      this.sent.push({ kind: "message", params });
      return {};
    };
    bridge.onopenlink = async (params) => {
      this.sent.push({ kind: "link", params });
      return {};
    };
    // Like Claude and ChatGPT, the frame follows the height the page reports (the App's autoResize).
    bridge.onsizechange = ({ height }) => {
      if (typeof height === "number" && height > 0) frame.style.height = `${Math.ceil(height)}px`;
    };
    bridge.onrequestdisplaymode = async (params) => {
      this.sent.push({ kind: "displayMode", params });
      return { mode: params.mode };
    };
    const initialized = new Promise<void>((resolve) => {
      bridge.oninitialized = () => resolve();
    });
    // Listen before the page loads: its first message is the handshake.
    await bridge.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!));
    frame.srcdoc = html;
    this.bridge = bridge;
    await initialized;
  }

  async toolInput(args: Record<string, unknown>) {
    await this.bridge!.sendToolInput({ arguments: args });
  }

  async toolResult(result: CallToolResult) {
    await this.bridge!.sendToolResult(result);
  }

  async cancelled() {
    await this.bridge!.sendToolCancelled({ reason: "The user stopped it." });
  }

  async theme(theme: "light" | "dark") {
    await this.bridge!.sendHostContextChange({ theme });
  }
}

window.testHost = new TestHost();
