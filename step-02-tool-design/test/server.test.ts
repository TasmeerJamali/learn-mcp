import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { badSaveInput } from "../src/examples/bad-create-note";
import { createNoteInput, listNotes, newNoteId, NOTE_ID_PATTERN, noteMetadata } from "../src/notes";

const MCP_URL = new URL("http://localhost/mcp");

// The SDK client's requests go straight to the Worker under test, inside the
// Workers runtime. The handler refuses requests without an allowed Host header
// (DNS-rebinding protection), so the helper sets the one a local request carries.
const workerFetch = (input: string | URL | Request, init?: RequestInit) => {
  const request = new Request(input, init);
  request.headers.set("host", MCP_URL.host);
  return exports.default.fetch(request);
};

type Era = "modern" | "legacy";

/** "modern" speaks the 2026-07-28 protocol; "legacy" the 2025 initialize handshake. */
async function connect(era: Era = "modern"): Promise<Client> {
  const client = new Client(
    { name: "step-02-tests", version: "1.0.0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
  );
  await client.connect(new StreamableHTTPClientTransport(MCP_URL, { fetch: workerFetch }));
  return client;
}

function textOf(result: { content?: unknown }): string {
  const blocks = (result.content ?? []) as Array<{ type: string; text?: string }>;
  return blocks.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
}

/** Invalid calls must fail with a message the model can act on, as a tool error or a protocol error. */
async function callExpectingError(client: Client, name: string, args: Record<string, unknown>) {
  return client
    .callTool({ name, arguments: args })
    .then((result) => ({ isError: result.isError === true, text: textOf(result) }))
    .catch((error: unknown) => ({ isError: true, text: String(error) }));
}

type NoteData = { id: string; account: string; text: string; tags: string[]; createdAt: string };

async function create(client: Client, account: string, text: string, tags?: string[]): Promise<NoteData> {
  const result = await client.callTool({ name: "create_note", arguments: { account, text, ...(tags ? { tags } : {}) } });
  expect(result.isError).toBeFalsy();
  return result.structuredContent as NoteData;
}

describe.each<Era>(["modern", "legacy"])("the notes server (%s protocol)", (era) => {
  it("lists the four notes tools with annotations that match what they do", async () => {
    const client = await connect(era);
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect([...byName.keys()].sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
    for (const tool of tools) {
      expect(tool.description?.length ?? 0).toBeGreaterThan(60);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.outputSchema?.type).toBe("object");
    }
    expect(byName.get("list_notes")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get("get_note")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get("create_note")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName.get("delete_note")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    await client.close();
  });

  it("keeps no state in memory: 20 concurrent saves each come back with their own account, and all reach KV", async () => {
    const client = await connect(era);
    const accounts = Array.from({ length: 20 }, (_, i) => `Concurrency ${era} ${i + 1}`);

    const notes = await Promise.all(accounts.map((account) => create(client, account, `Note for ${account}`)));

    notes.forEach((note, i) => {
      expect(note.account).toBe(accounts[i]);
      expect(note.text).toBe(`Note for ${accounts[i]}`);
    });
    expect(new Set(notes.map((n) => n.id)).size).toBe(20);
    const listed = await client.callTool({ name: "list_notes", arguments: { account: `Concurrency ${era}`, limit: 50 } });
    expect((listed.structuredContent as { notes: unknown[] }).notes).toHaveLength(20);
    await client.close();
  });
});

describe("a note's life: create, find, read, delete", () => {
  it("saves a note, finds it by account and tag, reads it, deletes it", async () => {
    const client = await connect();
    const note = await create(client, "Karachi Foods", "Called Ali, wants a price list on Friday.", ["call", "pricing"]);
    expect(note.id).toMatch(NOTE_ID_PATTERN);
    expect(note.tags).toEqual(["call", "pricing"]);

    const byAccount = await client.callTool({ name: "list_notes", arguments: { account: "karachi" } });
    expect((byAccount.structuredContent as { notes: Array<{ id: string }> }).notes.map((n) => n.id)).toContain(note.id);
    expect(textOf(byAccount)).toContain("Karachi Foods");

    const byTag = await client.callTool({ name: "list_notes", arguments: { tag: "pricing" } });
    expect((byTag.structuredContent as { notes: Array<{ id: string }> }).notes.map((n) => n.id)).toContain(note.id);
    const otherTag = await client.callTool({ name: "list_notes", arguments: { tag: "complaint" } });
    expect((otherTag.structuredContent as { notes: Array<{ id: string }> }).notes.map((n) => n.id)).not.toContain(note.id);

    const read = await client.callTool({ name: "get_note", arguments: { id: note.id } });
    expect(read.structuredContent).toEqual(note);

    const deleted = await client.callTool({ name: "delete_note", arguments: { id: note.id } });
    expect(deleted.structuredContent).toEqual({ id: note.id, deleted: true });

    const gone = await callExpectingError(client, "get_note", { id: note.id });
    expect(gone.isError).toBe(true);
    expect(gone.text).toContain("list_notes");
    await client.close();
  });

  it("stores each note in Workers KV, not in the Worker's memory", async () => {
    // Tests run in one copy of the Worker, so a note kept in memory would still
    // be found by get_note here. Reading KV directly is what proves it's stored
    // where every copy of the Worker can see it.
    const client = await connect();
    const note = await create(client, "Lahore Wholesale", "Visited the warehouse, stock looked low.", ["meeting"]);

    expect(await env.NOTES.get(`note:${note.id}`, "json")).toEqual(note);

    await client.callTool({ name: "delete_note", arguments: { id: note.id } });
    expect(await env.NOTES.get(`note:${note.id}`)).toBeNull();
    await client.close();
  });

  it("deleting a note that doesn't exist is a recoverable error, not a crash", async () => {
    const client = await connect();
    const outcome = await callExpectingError(client, "delete_note", { id: newNoteId() });
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain("Use list_notes");
    await client.close();
  });

  it("deleting the same note twice is safe: the second call just says it's gone", async () => {
    const client = await connect();
    const note = await create(client, "Twice Deleted Traders", "Short-lived note.");
    expect((await client.callTool({ name: "delete_note", arguments: { id: note.id } })).isError).toBeFalsy();
    const again = await callExpectingError(client, "delete_note", { id: note.id });
    expect(again.isError).toBe(true);
    expect(await env.NOTES.get(`note:${note.id}`)).toBeNull();
    await client.close();
  });

  it("lists newest first and says when more notes exist than it returned", async () => {
    const client = await connect();
    for (const text of ["first", "second", "third"]) await create(client, "Order Test Traders", text);

    const page = await client.callTool({ name: "list_notes", arguments: { account: "Order Test Traders", limit: 2 } });
    const data = page.structuredContent as { notes: Array<{ preview: string }>; truncated: boolean; reason: string | null };
    expect(data.notes).toHaveLength(2);
    expect(data.truncated).toBe(true);
    expect(data.reason).toBe("more_matches");
    expect(textOf(page)).toContain("raise the limit");
    await client.close();
  });

  it("says plainly when it stopped searching, rather than suggesting a bigger limit", async () => {
    const client = await connect();
    for (const text of ["one", "two", "three"]) await create(client, "Scan Cap Stores", text);

    // Search only the 2 newest notes in KV: the cap, not the limit, cuts the list short.
    const result = await listNotes(env.NOTES, { account: "Scan Cap Stores", limit: 50 }, 2);
    expect(result.truncated).toBe(true);
    expect(result.reason).toBe("scan_limit");
    await client.close();
  });

  it("shortens the preview when metadata would pass the byte budget (input the schema would refuse)", () => {
    // Control characters are refused by the schemas, but each one would cost 6
    // bytes as JSON, so this note would overflow KV's 1 KB metadata cap untrimmed.
    const worst = { id: "n_x", account: "\u0001".repeat(100), text: "\u0001".repeat(2000), tags: [], createdAt: "2026-11-29T00:00:00.000Z" };
    const size = new TextEncoder().encode(JSON.stringify(noteMetadata(worst))).length;
    expect(size).toBeLessThanOrEqual(900);
  });

  it("keeps each note's KV metadata under the 1 KB limit, even for long emoji-filled notes", async () => {
    const client = await connect();
    const note = await create(client, "😀".repeat(50), "📦".repeat(1000), ["order", "follow_up", "pricing", "call", "meeting"]);

    const { keys } = await env.NOTES.list({ prefix: `note:${note.id}` });
    const size = new TextEncoder().encode(JSON.stringify(keys[0]?.metadata)).length;
    expect(size).toBeGreaterThan(100);
    expect(size).toBeLessThanOrEqual(1024);
    // The preview cuts whole characters, never half an emoji.
    expect((keys[0]?.metadata as { preview: string }).preview).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    await client.close();
  });

  it("new ids sort before older ones, so KV lists newest first", () => {
    const older = newNoteId(Date.UTC(2026, 0, 1));
    const newer = newNoteId(Date.UTC(2026, 10, 29));
    expect(older).toMatch(NOTE_ID_PATTERN);
    expect([older, newer].sort()).toEqual([newer, older]);
  });
});

describe("inputs are checked before anything is saved", () => {
  it("refuses a malformed id and says where to get a real one", async () => {
    const client = await connect();
    const outcome = await callExpectingError(client, "get_note", { id: "note-1" });
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain("Get the id from list_notes");
    await client.close();
  });

  it("refuses an empty note, an unknown tag and too many tags", async () => {
    const client = await connect();
    const empty = await callExpectingError(client, "create_note", { account: "Karachi Foods", text: "   " });
    expect(empty.isError).toBe(true);
    expect(empty.text).toContain("Write what happened");

    const badTag = await callExpectingError(client, "create_note", { account: "Karachi Foods", text: "x", tags: ["urgent"] });
    expect(badTag.isError).toBe(true);

    const bell = await callExpectingError(client, "create_note", { account: "Karachi Foods", text: "Called Ali\u0007" });
    expect(bell.isError).toBe(true);
    expect(bell.text).toContain("no other control characters");

    const twoLines = await client.callTool({ name: "create_note", arguments: { account: "Karachi Foods", text: "Called Ali.\nWants prices." } });
    expect(twoLines.isError).toBeFalsy();

    const accountBreak = await callExpectingError(client, "create_note", { account: "Karachi\nFoods", text: "x" });
    expect(accountBreak.isError).toBe(true);

    const manyTags = await callExpectingError(client, "create_note", {
      account: "Karachi Foods",
      text: "x",
      tags: ["call", "meeting", "follow_up", "pricing", "order", "complaint"],
    });
    expect(manyTags.isError).toBe(true);
    await client.close();
  });

  it("a loose schema lets nonsense through; the real one stops it (tool-design-comparison.md)", () => {
    // The bad tool accepts any value at all in its one "data" field.
    expect(badSaveInput.safeParse({ data: 42 }).success).toBe(true);
    expect(badSaveInput.safeParse({ data: null }).success).toBe(true);
    expect(badSaveInput.safeParse({ data: { anything: "goes" } }).success).toBe(true);
    // The real create_note needs an account and text, and nothing else gets in.
    expect(createNoteInput.safeParse({}).success).toBe(false);
    expect(createNoteInput.safeParse({ data: 42 }).success).toBe(false);
    expect(createNoteInput.safeParse({ account: "Karachi Foods", text: "Called Ali." }).success).toBe(true);
  });
});

describe("protection against DNS rebinding", () => {
  const post = (host?: string) => {
    const headers = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream" });
    if (host) headers.set("host", host);
    return exports.default.fetch(
      new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }),
    );
  };

  it("refuses a request whose Host header names another site", async () => {
    expect((await post("evil.example")).status).toBe(403);
  });

  it("refuses a request with no Host header", async () => {
    expect((await post()).status).toBe(403);
  });
});

describe("other paths", () => {
  it("answers / with a short plain-text pointer to /mcp", async () => {
    const response = await exports.default.fetch(new Request("http://localhost/"));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("/mcp");
  });

  it("returns 404 for unknown paths", async () => {
    const response = await exports.default.fetch(new Request("http://localhost/nope"));
    expect(response.status).toBe(404);
  });
});
