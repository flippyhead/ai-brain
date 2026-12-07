import { internalAction } from "../../_generated/server";
import { v } from "convex/values";

export const EMBEDDING_DIMENSIONS = 1536;
export const OPENAI_EMBEDDING_MODEL = "text-embedding-3-large";
/**
 * Versioned tag persisted on thoughts and facts so backfill migrations can
 * idempotently upgrade legacy `text-embedding-3-small` or raw-content vectors
 * to contextualized `text-embedding-3-large` @ 1536 dims without schema index
 * rebuilds.
 */
export const CURRENT_EMBEDDING_MODEL = "text-embedding-3-large-1536-v2";

/**
 * Composes the contextualized text embedded for a thought.
 *
 * Prepending type, summary, topics, and people anchors long thoughts so their
 * embedding centroid is not diluted by secondary details — improving both
 * paraphrase recall and write-time contradiction detection.
 */
export function buildThoughtEmbeddingText(
  content: string,
  metadata: {
    type: string;
    summary: string;
    topics: readonly string[];
    people: readonly string[];
  },
): string {
  const headerLines: string[] = [];
  const summary = metadata.summary.trim();
  headerLines.push(summary ? `[${metadata.type}] ${summary}` : `[${metadata.type}]`);

  const topics = metadata.topics.map((topic) => topic.trim()).filter(Boolean);
  if (topics.length > 0) {
    headerLines.push(`Topics: ${topics.join(", ")}`);
  }

  const people = metadata.people.map((person) => person.trim()).filter(Boolean);
  if (people.length > 0) {
    headerLines.push(`People: ${people.join(", ")}`);
  }

  return `${headerLines.join("\n")}\n\n${content.trim()}`;
}

export const generateEmbedding = internalAction({
  args: { text: v.string() },
  returns: v.array(v.float64()),
  handler: async (_ctx, args): Promise<number[]> => {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error("OPENAI_API_KEY is not configured");

    const response = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: OPENAI_EMBEDDING_MODEL,
        dimensions: EMBEDDING_DIMENSIONS,
        input: args.text,
      }),
    });

    if (!response.ok) {
      throw new Error(`OpenAI embedding failed: ${response.statusText}`);
    }

    const data = (await response.json()) as {
      data?: Array<{ embedding?: unknown }>;
    };
    const embedding = data.data?.[0]?.embedding;
    if (
      !Array.isArray(embedding) ||
      embedding.length !== EMBEDDING_DIMENSIONS ||
      !embedding.every(
        (value): value is number =>
          typeof value === "number" && Number.isFinite(value),
      )
    ) {
      throw new Error("OpenAI embedding returned an invalid vector");
    }
    return embedding;
  },
});
