/**
 * UserState (step 11): one Durable Object per signed-in user, holding state
 * that must be exact and that doesn't belong in the business database:
 *
 * - the user's draft order, built over several tool calls (add_to_draft,
 *   view_draft, clear_draft, submit_draft), and cleared by an alarm when it is
 *   left untouched for a day;
 * - the user's write rate limit: at most 20 write-tool calls in any 60 seconds.
 *
 * Every request for one name reaches the same single object, and each
 * read-then-write below uses the synchronous storage API of SQLite-backed
 * objects (ctx.storage.kv), with nothing awaited between the read and the
 * write: no other call can run in between, so twenty simultaneous calls take
 * the last twenty places exactly and no change to a draft is lost. (With the
 * asynchronous get/put, a burst of calls through MCP lost about one change in
 * a hundred in the tests; see NOTES.md.)
 *
 * The object is named org:<orgId>:user:<userId> (tenantObjectName, step 7)
 * from the verified token, never from tool input (src/index.ts, userState()).
 * It holds no rows from Neon: the draft is product names and quantities, and
 * prices and the order itself come from Postgres when it is submitted.
 */
import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

/** The write limit: this many write-tool calls per user in any window of this length. */
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;
/** A draft nobody touches for this long is cleared by the object's alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** How long a submission holds the draft before it may be tried again (if the Worker died mid-way). */
export const SUBMIT_HOLD_MS = 60_000;
/** create_order's own limits, so a draft can always be submitted. */
export const DRAFT_MAX_LINES = 20;
export const DRAFT_MAX_QUANTITY = 10_000;

export interface DraftLine {
  product: string;
  quantity: number;
}

export interface Draft {
  customer_email: string | null;
  order_date: string | null;
  items: DraftLine[];
  /** When the draft last changed (ms since the epoch). */
  updated_at: number;
  /** Set while submit_draft is saving it: the submission's id and when its hold ends. */
  submitting: { id: string; until: number } | null;
}

export interface DraftChange {
  customer_email?: string;
  order_date?: string;
  /** Added to the draft; a product already on it gets the quantities added up. */
  items?: DraftLine[];
}

export type DraftResult = { ok: true; draft: Draft } | { ok: false; error: string };
export type Hit = { allowed: true; remaining: number } | { allowed: false; retryAfterMs: number };

const DRAFT = "draft";
const WRITES = "writes";

/** The object's name for a user: from the verified company and user ids only. */
export const userStateName = (ctx: Pick<TenantContext, "orgId" | "userId">) => tenantObjectName(ctx, "user", ctx.userId);

export class UserState extends DurableObject<Env> {
  /**
   * Counts one write-tool call, or refuses it: at most WRITE_LIMIT in any
   * WRITE_WINDOW_MS (a sliding window of the calls' times, so the limit is
   * exact, not per calendar minute). `now` is a parameter for the tests.
   */
  async hit(now: number = Date.now()): Promise<Hit> {
    const recent = (this.ctx.storage.kv.get<number[]>(WRITES) ?? []).filter((at) => at > now - WRITE_WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      this.ctx.storage.kv.put(WRITES, recent);
      return { allowed: false, retryAfterMs: recent[0]! + WRITE_WINDOW_MS - now };
    }
    recent.push(now);
    this.ctx.storage.kv.put(WRITES, recent);
    return { allowed: true, remaining: WRITE_LIMIT - recent.length };
  }

  async getDraft(): Promise<Draft | null> {
    return this.draft();
  }

  /** The stored draft, read synchronously. */
  private draft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>(DRAFT) ?? null;
  }

  /** Adds to the draft (or starts one), and pushes its expiry a day out. */
  async addToDraft(change: DraftChange, now: number = Date.now()): Promise<DraftResult> {
    const draft: Draft = this.draft() ?? { customer_email: null, order_date: null, items: [], updated_at: now, submitting: null };
    if (draft.submitting && draft.submitting.until > now) return { ok: false, error: "The draft is being submitted right now. Look at it again in a moment." };
    const items = draft.items.map((line) => ({ ...line }));
    for (const line of change.items ?? []) {
      const same = items.find((item) => item.product.toLowerCase() === line.product.toLowerCase());
      if (same) same.quantity += line.quantity;
      else items.push({ ...line });
    }
    if (items.length > DRAFT_MAX_LINES) return { ok: false, error: `A draft holds at most ${DRAFT_MAX_LINES} products; this would make ${items.length}. Submit or clear it first.` };
    const tooMany = items.find((item) => item.quantity > DRAFT_MAX_QUANTITY);
    if (tooMany) return { ok: false, error: `${tooMany.product} would come to ${tooMany.quantity}; one line holds at most ${DRAFT_MAX_QUANTITY.toLocaleString("en-US")}.` };
    const next: Draft = {
      customer_email: change.customer_email ?? draft.customer_email,
      order_date: change.order_date ?? draft.order_date,
      items,
      updated_at: now,
      submitting: null,
    };
    this.ctx.storage.kv.put(DRAFT, next);
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft: next };
  }

  async clearDraft(now: number = Date.now()): Promise<{ ok: true; cleared: boolean } | { ok: false; error: string }> {
    const draft = this.draft();
    if (draft?.submitting && draft.submitting.until > now) return { ok: false, error: "The draft is being submitted right now. Look at it again in a moment." };
    this.ctx.storage.kv.delete(DRAFT);
    await this.ctx.storage.deleteAlarm();
    return { ok: true, cleared: draft !== null };
  }

  /**
   * Holds the draft for one submission and hands it over. A second submit_draft
   * while the first is saving is refused, so one draft can't become two orders.
   */
  async beginSubmit(now: number = Date.now()): Promise<{ ok: true; id: string; draft: Draft } | { ok: false; error: string }> {
    const draft = this.draft();
    if (!draft || draft.items.length === 0) return { ok: false, error: "The draft is empty: add products with add_to_draft first." };
    if (draft.submitting && draft.submitting.until > now) return { ok: false, error: "The draft is already being submitted. Look at your orders in a moment instead of submitting it again." };
    const id = crypto.randomUUID();
    this.ctx.storage.kv.put(DRAFT, { ...draft, submitting: { id, until: now + SUBMIT_HOLD_MS } });
    return { ok: true, id, draft };
  }

  /** After the order was saved: clear the draft. If saving failed: release it, unchanged, to fix and submit again. */
  async finishSubmit(id: string, saved: boolean): Promise<void> {
    const draft = this.draft();
    if (!draft || draft.submitting?.id !== id) return;
    if (saved) {
      this.ctx.storage.kv.delete(DRAFT);
      await this.ctx.storage.deleteAlarm();
    } else {
      this.ctx.storage.kv.put(DRAFT, { ...draft, submitting: null });
    }
  }

  /**
   * The alarm: clears a draft left untouched for DRAFT_TTL_MS. A draft changed
   * since the alarm was set gets a new alarm instead. Between requests and
   * alarms the object holds nothing in memory: the runtime evicts it, its
   * storage stays, and the alarm wakes it again when it is due.
   */
  override async alarm(): Promise<void> {
    const draft = this.draft();
    if (!draft) return;
    const due = draft.updated_at + DRAFT_TTL_MS;
    if (Date.now() >= due) this.ctx.storage.kv.delete(DRAFT);
    else await this.ctx.storage.setAlarm(due);
  }
}
