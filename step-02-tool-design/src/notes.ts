/**
 * The notes store: account notes for Stockroom's sales reps, in Workers KV.
 *
 * Why KV and not memory: Cloudflare runs many copies of this Worker and starts
 * or stops them at any time, so a note kept in a variable would vanish, or be
 * visible to one copy and not another. KV is shared by every copy. It is
 * eventually consistent (a change can take up to a minute to reach other
 * regions), which is fine for notes. Business data moves to Postgres in step 5.
 */
import { z } from "zod";

export const NOTE_TAGS = ["call", "meeting", "follow_up", "pricing", "order", "complaint", "other"] as const;
export type NoteTag = (typeof NOTE_TAGS)[number];

export interface Note {
  id: string;
  account: string;
  text: string;
  tags: NoteTag[];
  createdAt: string;
}

/** What list_notes returns for each note: enough to choose one, not the full text. */
export interface NoteSummary {
  id: string;
  account: string;
  preview: string;
  tags: NoteTag[];
  createdAt: string;
}

// Stored as KV metadata so list_notes never has to read every note. KV caps
// metadata at 1024 bytes, so the preview is short.
type NoteMetadata = Omit<NoteSummary, "id">;

const KEY_PREFIX = "note:";
const PREVIEW_LENGTH = 80;
// KV caps metadata at 1024 bytes of JSON. Leave room to spare.
const METADATA_BYTE_BUDGET = 900;
/** list_notes looks at most at this many of the newest notes. */
export const LIST_SCAN_LIMIT = 1000;

/** Note ids are "n_" plus 17 lowercase letters or digits, for example n_2x9k1c0q8b7f3a1d2. */
export const NOTE_ID_PATTERN = /^n_[0-9a-z]{17}$/;

// The largest 13-digit millisecond timestamp. Counting down from it makes newer
// notes sort first in KV, which lists keys in alphabetical order.
const MAX_TIMESTAMP = 9_999_999_999_999;

export function newNoteId(now: number = Date.now()): string {
  const newestFirst = (MAX_TIMESTAMP - now).toString(36).padStart(9, "0");
  const random = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  return `n_${newestFirst}${random}`;
}

function preview(text: string, maxChars: number = PREVIEW_LENGTH): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  // Count characters, not UTF-16 units, so an emoji is never cut in half.
  const chars = Array.from(oneLine);
  return chars.length <= maxChars ? oneLine : `${chars.slice(0, maxChars - 1).join("")}…`;
}

const encodedSize = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** Builds the KV metadata, shortening the preview until it fits the byte budget. */
export function noteMetadata(note: Note): NoteMetadata {
  for (let chars = PREVIEW_LENGTH; chars > 1; chars -= 8) {
    const metadata: NoteMetadata = { account: note.account, preview: preview(note.text, chars), tags: note.tags, createdAt: note.createdAt };
    if (encodedSize(metadata) <= METADATA_BYTE_BUDGET) return metadata;
  }
  return { account: note.account, preview: "…", tags: note.tags, createdAt: note.createdAt };
}

export async function createNote(kv: KVNamespace, input: { account: string; text: string; tags?: NoteTag[] }): Promise<Note> {
  const note: Note = {
    id: newNoteId(),
    account: input.account,
    text: input.text,
    tags: [...new Set(input.tags ?? [])],
    createdAt: new Date().toISOString(),
  };
  await kv.put(KEY_PREFIX + note.id, JSON.stringify(note), { metadata: noteMetadata(note) });
  return note;
}

export async function getNote(kv: KVNamespace, id: string): Promise<Note | null> {
  return kv.get<Note>(KEY_PREFIX + id, "json");
}

/**
 * Deletes a note and says whether it was there. It always sends the delete:
 * KV is eventually consistent, so a note saved moments ago in another region
 * may not be visible here yet, and it should still be deleted.
 */
export async function deleteNote(kv: KVNamespace, id: string): Promise<boolean> {
  const key = KEY_PREFIX + id;
  const existed = (await kv.get(key)) !== null;
  await kv.delete(key);
  return existed;
}

export interface ListResult {
  notes: NoteSummary[];
  /** True when more notes may match than were returned. */
  truncated: boolean;
  /** Why: more matches than the limit, or only the newest notes were searched. */
  reason: "more_matches" | "scan_limit" | null;
}

/** Newest notes first, optionally only for one account (any part of the name, any case) or one tag. */
export async function listNotes(
  kv: KVNamespace,
  filters: { account?: string; tag?: NoteTag; limit: number },
  scanLimit: number = LIST_SCAN_LIMIT,
): Promise<ListResult> {
  const wantedAccount = filters.account?.toLocaleLowerCase();
  const matches: NoteSummary[] = [];
  let scanned = 0;
  let cursor: string | undefined;
  let complete = false;

  while (scanned < scanLimit) {
    const page = await kv.list<NoteMetadata>({ prefix: KEY_PREFIX, limit: Math.min(1000, scanLimit - scanned), cursor });
    scanned += page.keys.length;
    for (const key of page.keys) {
      const meta = key.metadata;
      if (!meta) continue; // written outside these tools: skip rather than guess
      if (wantedAccount && !meta.account.toLocaleLowerCase().includes(wantedAccount)) continue;
      if (filters.tag && !meta.tags.includes(filters.tag)) continue;
      matches.push({ id: key.name.slice(KEY_PREFIX.length), ...meta });
    }
    if (page.list_complete) { complete = true; break; }
    cursor = page.cursor;
  }

  const reason = matches.length > filters.limit ? "more_matches" : complete ? null : "scan_limit";
  return { notes: matches.slice(0, filters.limit), truncated: reason !== null, reason };
}

// ---- Input schemas, shared by the tools and the tests. Tight on purpose:
// a bad call fails early, with a message the model can act on.

export const accountSchema = z
  .string()
  .trim()
  .min(1, "Name the customer account, for example \"Karachi Foods\".")
  .max(100, "Account names are limited to 100 characters.")
  .refine((value) => !/\p{Cc}/u.test(value), "Account names can't contain control characters such as line breaks.");

export const noteIdSchema = z
  .string()
  .trim()
  .regex(NOTE_ID_PATTERN, "Note ids look like n_ followed by 17 letters or digits. Get the id from list_notes.")
  .describe("The note's id, as returned by list_notes or create_note, for example n_2x9k1c0q8b7f3a1d2.");

export const tagSchema = z.enum(NOTE_TAGS);

export const createNoteInput = z.object({
  account: accountSchema.describe('The customer account the note is about, for example "Karachi Foods".'),
  text: z
    .string()
    .trim()
    .min(1, "Write what happened or what to remember.")
    .max(2000, "Notes are limited to 2,000 characters; split a longer one into two notes.")
    // Line breaks and tabs are fine in a note; other control characters are not.
    .refine((value) => !/[^\P{Cc}\n\r\t]/u.test(value), "Notes can contain line breaks and tabs, but no other control characters.")
    .describe('What happened or what to remember, for example "Called Ali, wants a price list on Friday."'),
  tags: z
    .array(tagSchema)
    .max(5, "Use at most 5 tags.")
    .optional()
    .describe("Optional labels for finding the note later."),
});
