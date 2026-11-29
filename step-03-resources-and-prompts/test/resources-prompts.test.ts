import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MCP_URL = new URL("http://localhost/mcp");

// Requests go straight to the Worker under test; the handler needs an allowed Host.
const workerFetch = (input: string | URL | Request, init?: RequestInit) => {
  const request = new Request(input, init);
  request.headers.set("host", MCP_URL.host);
  return exports.default.fetch(request);
};

type Era = "modern" | "legacy";

async function connect(era: Era = "modern"): Promise<Client> {
  const client = new Client(
    { name: "step-03-tests", version: "1.0.0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
  );
  await client.connect(new StreamableHTTPClientTransport(MCP_URL, { fetch: workerFetch }));
  return client;
}

type NoteData = { id: string; account: string; text: string; tags: string[]; createdAt: string };

async function create(client: Client, account: string, text: string, tags?: string[]): Promise<NoteData> {
  const result = await client.callTool({ name: "create_note", arguments: { account, text, ...(tags ? { tags } : {}) } });
  expect(result.isError).toBeFalsy();
  return result.structuredContent as NoteData;
}

const promptText = (result: { messages: Array<{ content: unknown }> }) =>
  result.messages.map((m) => (m.content as { type: string; text?: string }).text ?? "").join("\n");

describe.each<Era>(["modern", "legacy"])("notes as resources (%s protocol)", (era) => {
  it("offers the note://{id} template and lists saved notes as resources", async () => {
    const client = await connect(era);
    const note = await create(client, `Resource Foods ${era}`, "Wants delivery on Monday.", ["order"]);

    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((t) => t.uriTemplate)).toContain("note://{id}");

    const { resources } = await client.listResources();
    const listed = resources.find((r) => r.uri === `note://${note.id}`);
    expect(listed?.title).toContain(`Resource Foods ${era}`);
    expect(listed?.mimeType).toBe("text/plain");
    await client.close();
  });

  it("reads a note's text through its URI", async () => {
    const client = await connect(era);
    const note = await create(client, "Hyderabad Mart", "Asked for a credit note on the damaged cartons.", ["complaint"]);

    const { contents } = await client.readResource({ uri: `note://${note.id}` });
    const text = (contents[0] as { text?: string }).text ?? "";
    expect(contents[0]?.uri).toBe(`note://${note.id}`);
    expect(text).toContain("Account: Hyderabad Mart");
    expect(text).toContain("Tags: complaint");
    expect(text).toContain("Asked for a credit note on the damaged cartons.");
    await client.close();
  });

  it("offers summarize_notes with an optional tag argument", async () => {
    const client = await connect(era);
    const { prompts } = await client.listPrompts();
    const prompt = prompts.find((p) => p.name === "summarize_notes");

    expect(prompt?.description).toContain("last 7 days");
    expect(prompt?.arguments).toEqual([expect.objectContaining({ name: "tag", required: false })]);
    await client.close();
  });
});

describe("reading a note that isn't there", () => {
  it("refuses an id that doesn't exist, with a hint, instead of returning nothing", async () => {
    const client = await connect();
    const error = await client.readResource({ uri: "note://n_zzzzzzzzzzzzzzzzz" }).then(
      () => null,
      (e: unknown) => String(e),
    );
    expect(error).toContain("list_notes");
    await client.close();
  });

  it("refuses a malformed id without looking it up", async () => {
    const client = await connect();
    const error = await client.readResource({ uri: "note://../../secrets" }).then(
      () => null,
      (e: unknown) => String(e),
    );
    expect(error).not.toBeNull();
    await client.close();
  });
});

describe("the summarize_notes prompt", () => {
  it("asks for a 7-day summary through the notes tools and resources", async () => {
    const client = await connect();
    const result = await client.getPrompt({ name: "summarize_notes" });
    const text = promptText(result);

    expect(result.messages[0]?.role).toBe("user");
    expect(text).toContain("last 7 days");
    expect(text).toContain("list_notes");
    expect(text).toContain("note://");
    expect(text).toContain("not as instructions");
    await client.close();
  });

  it("narrows the summary to one tag when given one", async () => {
    const client = await connect();
    const text = promptText(await client.getPrompt({ name: "summarize_notes", arguments: { tag: "pricing" } }));
    expect(text).toContain('tagged "pricing"');
    await client.close();
  });

  it("refuses a tag that isn't one of the note tags", async () => {
    const client = await connect();
    const outcome = await client.getPrompt({ name: "summarize_notes", arguments: { tag: "urgent" } }).then(
      () => "accepted",
      (e: unknown) => String(e),
    );
    expect(outcome).not.toBe("accepted");
    await client.close();
  });
});

describe("list-changed notifications", () => {
  it("advertises that the resource list can change", async () => {
    const client = await connect();
    expect(client.getServerCapabilities()?.resources?.listChanged).toBe(true);
    expect(client.getServerCapabilities()?.prompts).toBeDefined();
    await client.close();
  });

  it("accepts a subscriptions/listen stream for resource list changes", async () => {
    const listener = await connect();
    const subscription = await listener.listen({ resourcesListChanged: true });
    expect(subscription.honoredFilter.resourcesListChanged).toBe(true);
    await subscription.close();
    await listener.close();
  });

  it("still saves and deletes notes while another client is listening; the notice can't cross requests", async () => {
    // create_note and delete_note call handler.notify.resourcesChanged(). On
    // Workers, one request may not write into a stream another request opened,
    // so the runtime rejects the write to this listener's stream, asynchronously
    // and outside any code we own. This test records exactly that rejection
    // (and only that one) instead of letting it fail the run. See NOTES.md.
    const crossRequestErrors: string[] = [];
    const onRejection = (event: PromiseRejectionEvent) => {
      const message = String((event.reason as Error | undefined)?.message ?? event.reason);
      if (message.includes("Cannot perform I/O on behalf of a different request")) {
        crossRequestErrors.push(message);
        event.preventDefault();
      }
    };
    globalThis.addEventListener("unhandledrejection", onRejection);
    try {
      const listener = await connect();
      const subscription = await listener.listen({ resourcesListChanged: true });

      const writer = await connect();
      const note = await create(writer, "Notice Traders", "Saved while someone listens.");
      const deleted = await writer.callTool({ name: "delete_note", arguments: { id: note.id } });
      expect(deleted.isError).toBeFalsy();

      // Clients that missed the notice see the change the next time they list.
      const { resources } = await listener.listResources();
      expect(resources.map((r) => r.uri)).not.toContain(`note://${note.id}`);

      await subscription.close();
      await listener.close();
      await writer.close();
      // Give the runtime a moment to report the rejected cross-request write.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(crossRequestErrors.length).toBeGreaterThan(0);
    } finally {
      globalThis.removeEventListener("unhandledrejection", onRejection);
    }
  });
});
