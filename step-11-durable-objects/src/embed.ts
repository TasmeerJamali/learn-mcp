/**
 * Embeddings: text in, 1,024 numbers out, placing the text's meaning in space
 * so that texts that mean the same thing sit close together (cosine distance).
 *
 * - In production the Worker's AI binding runs bge-m3 on Workers AI
 *   (@cf/baai/bge-m3, 1,024 dimensions, vectors already of length 1).
 * - Tests, CI and the eval's CI mode use a deterministic test embedder instead
 *   (EMBEDDER=test): no network, no Cloudflare login, the same vector for the
 *   same text every time. It hashes words (and word pairs) into the 1,024
 *   slots, so it finds passages that share words, a fair stand-in for wiring
 *   and isolation tests, though it doesn't understand meaning.
 * Every vector is checked: a wrong length or a missing one fails loudly rather
 * than being stored or searched with.
 */

export const DIMENSIONS = 1024;
export const MODEL = "@cf/baai/bge-m3";

export type EmbedderName = "bge-m3" | "test";

/**
 * The cosine similarity below which a passage doesn't count as an answer, per
 * embedder. Tuned with `npm run eval:retrieval` (NOTES.md has the runs): with
 * bge-m3 the weakest right answer scored 0.596 and the closest off-topic
 * question 0.553 ("deliver on Sundays" against "cash on delivery"), so 0.58
 * sits between them. The test embedder only counts shared words, so its own
 * threshold is lower and tuned on the same questions in the test suite.
 */
export const ABSTAIN_BELOW: Record<EmbedderName, number> = { "bge-m3": 0.58, test: 0.1 };

interface AiBinding {
  run(model: string, input: { text: string[] }): Promise<{ data?: number[][]; shape?: number[] }>;
}

export interface EmbedEnv {
  AI?: AiBinding;
  EMBEDDER?: string;
}

export function embedderOf(env: EmbedEnv): EmbedderName {
  return env.EMBEDDER === "test" ? "test" : "bge-m3";
}

/** Fails unless there is exactly one vector per text and each has 1,024 finite numbers. */
export function checkVectors(vectors: unknown, count: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== count) {
    throw new Error(`The embedding model returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${count} texts.`);
  }
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS || !vector.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new Error(`The embedding model returned a vector that isn't ${DIMENSIONS} numbers.`);
    }
  }
  return vectors as number[][];
}

/** Embeds up to 100 texts in one call. */
export async function embed(env: EmbedEnv, texts: string[]): Promise<number[][]> {
  if (!texts.length) return [];
  if (texts.length > 100) throw new Error("Embed at most 100 texts at a time.");
  if (embedderOf(env) === "test") return checkVectors(texts.map(testEmbedding), texts.length);
  if (!env.AI) throw new Error("The AI binding is missing; see wrangler.jsonc.");
  const result = await env.AI.run(MODEL, { text: texts });
  return checkVectors(result.data, texts.length);
}

/** pgvector's text form of a vector: '[0.1,0.2,...]', passed as a query parameter. */
export const toSql = (vector: number[]) => `[${vector.join(",")}]`;

// ---- The deterministic test embedder.

const STOP = new Set(["a", "an", "the", "is", "are", "be", "can", "do", "does", "of", "on", "in", "to", "for", "and", "or", "our", "we", "i", "my", "any", "it", "its", "with", "by", "at", "as", "this", "that", "what", "how", "who", "if"]);

/** Lower-case words, with a light stem so "returns", "returned" and "return" meet. */
function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9%]+/g) ?? [])
    .filter((w) => !STOP.has(w))
    .map((w) => w.replace(/(ing|ed|es|s)$/, "").replace(/(.)\1$/, "$1"))
    .filter(Boolean);
}

/** 32-bit FNV-1a: the same slot for the same word, always. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export function testEmbedding(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const tokens = words(text);
  const features = [...tokens, ...tokens.slice(1).map((w, i) => `${tokens[i]} ${w}`)];
  for (const feature of features) {
    const h = hash(feature);
    vector[h % DIMENSIONS]! += (h & 0x80000000 ? -1 : 1) * (feature.includes(" ") ? 0.5 : 1);
  }
  const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  // An empty text still gets a valid unit vector, so nothing downstream divides by zero.
  if (norm === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((x) => x / norm);
}
