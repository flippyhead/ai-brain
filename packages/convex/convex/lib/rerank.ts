/**
 * Stage-2 cross-encoder reranker backed by Voyage AI (`rerank-2.5`).
 *
 * Hybrid search (vector + keyword) is optimized for recall: getting the right
 * memories into the top ~25 candidates across both facts and thoughts. A
 * cross-encoder reads the query and each candidate jointly, putting facts and
 * thoughts on one calibrated 0..1 relevance scale, lifting semantic paraphrases,
 * steering toward newer current decisions over older plans, and dropping
 * irrelevant hits below `RERANK_MIN_SCORE`.
 *
 * Always fails soft: if `VOYAGE_API_KEY` is unset, the provider errors, or the
 * request exceeds `RERANK_TIMEOUT_MS`, callers fall back transparently to the
 * Stage-1 hybrid blend.
 */

export const VOYAGE_RERANK_URL = "https://api.voyageai.com/v1/rerank";
export const VOYAGE_RERANK_MODEL = "rerank-2.5";

/** Candidates drawn from each store before joint cross-encoder reranking. */
export const RERANK_FACT_CANDIDATE_POOL = 10;
export const RERANK_THOUGHT_CANDIDATE_POOL = 15;
export const RERANK_MAX_CANDIDATES =
  RERANK_FACT_CANDIDATE_POOL + RERANK_THOUGHT_CANDIDATE_POOL;

/**
 * Minimum cross-encoder relevance score to keep a candidate. Voyage `rerank-2.5`
 * outputs calibrated scores in [0, 1]; tangential memories (such as an
 * unrelated personal fact on a project question) typically score below 0.20.
 */
export const RERANK_MIN_SCORE = 0.25;

/** Per-request timeout so an external stall never blocks interactive recall. */
export const RERANK_TIMEOUT_MS = 1_500;

/** Max characters sent per candidate document to keep latency and cost tight. */
const MAX_DOCUMENT_CHARS = 1_200;

/** Max characters in the snippet portion of a thought rerank document. */
export const RERANK_SNIPPET_CHARS = 240;

export const RERANK_INSTRUCTION =
  "Prioritize memories that directly answer the user's question, match the named topic or paraphrase, and prefer newer current decisions over older plans or tangential personal details.";

export type RerankCandidate = {
  id: string;
  kind: "fact" | "thought";
  text: string;
  createdAt?: number;
};

export type RerankScoredItem<T extends RerankCandidate> = {
  item: T;
  score: number;
};

export type RerankResult<T extends RerankCandidate> = {
  applied: boolean;
  results: Array<RerankScoredItem<T>>;
};

/**
 * Truncates raw thought content to the exact 240-code-point snippet window
 * used by `thoughts.mcpActions.search`, so both `recall_context` and
 * `evalRecall` feed the cross-encoder identical thought documents.
 */
export function truncateRerankSnippet(content: string): string {
  const chars: string[] = [];
  for (const ch of content) {
    if (chars.length >= RERANK_SNIPPET_CHARS) {
      return chars.join("") + "…";
    }
    chars.push(ch);
  }
  return content;
}

export function buildFactRerankCandidate(fact: {
  id: string;
  statement: string;
  createdAt?: number;
}): RerankCandidate {
  return {
    id: fact.id,
    kind: "fact",
    text: fact.statement,
    createdAt: fact.createdAt,
  };
}

export function buildThoughtRerankCandidate(thought: {
  id: string;
  type: string;
  summary: string;
  topics: readonly string[];
  snippet?: string;
  content?: string;
  createdAt?: number;
}): RerankCandidate {
  const topicsPart =
    thought.topics.length > 0 ? ` | Topics: ${thought.topics.join(", ")}` : "";
  const snippet =
    thought.snippet ?? truncateRerankSnippet(thought.content ?? "");
  return {
    id: thought.id,
    kind: "thought",
    text: `[${thought.type}] ${thought.summary}${topicsPart}\n${snippet}`,
    createdAt: thought.createdAt,
  };
}

export function formatRerankDocument(candidate: RerankCandidate): string {
  const datePart =
    candidate.createdAt !== undefined && Number.isFinite(candidate.createdAt)
      ? ` (${new Date(candidate.createdAt).toISOString().slice(0, 10)})`
      : "";
  const prefix = `[${candidate.kind}${datePart}] `;
  const body = candidate.text.trim();
  const full = `${prefix}${body}`;
  return full.length <= MAX_DOCUMENT_CHARS
    ? full
    : `${full.slice(0, MAX_DOCUMENT_CHARS - 1)}…`;
}

export function buildRerankQuery(query: string): string {
  return `${RERANK_INSTRUCTION}\n\nQuery: ${query.trim()}`;
}

export async function rerankCandidates<T extends RerankCandidate>(
  query: string,
  candidates: readonly T[],
  options: {
    apiKey?: string;
    topK?: number;
    minScore?: number;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
  } = {},
): Promise<RerankResult<T>> {
  const apiKey = options.apiKey?.trim();
  if (!apiKey || candidates.length === 0) {
    return { applied: false, results: [] };
  }

  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return { applied: false, results: [] };
  }

  const bounded = candidates.slice(0, RERANK_MAX_CANDIDATES);
  const topK = options.topK ?? bounded.length;
  if (topK <= 0) {
    return { applied: true, results: [] };
  }
  const minScore = options.minScore ?? RERANK_MIN_SCORE;
  const timeoutMs = options.timeoutMs ?? RERANK_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(VOYAGE_RERANK_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: VOYAGE_RERANK_MODEL,
        query: buildRerankQuery(trimmedQuery),
        documents: bounded.map(formatRerankDocument),
        top_k: bounded.length,
        return_documents: false,
        truncation: true,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      console.warn(
        `[rerank] Voyage rerank unavailable (${response.status} ${response.statusText}); falling back to hybrid blend`,
      );
      return { applied: false, results: [] };
    }

    const payload = (await response.json()) as {
      data?: Array<{ index?: unknown; relevance_score?: unknown }>;
    };
    if (!Array.isArray(payload.data)) {
      console.warn(
        "[rerank] Voyage rerank returned unexpected payload shape; falling back to hybrid blend",
      );
      return { applied: false, results: [] };
    }

    const seen = new Set<number>();
    const scored: Array<RerankScoredItem<T>> = [];
    for (const entry of payload.data) {
      const index = entry?.index;
      const score = entry?.relevance_score;
      if (
        typeof index !== "number" ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= bounded.length ||
        seen.has(index) ||
        typeof score !== "number" ||
        !Number.isFinite(score)
      ) {
        continue;
      }
      seen.add(index);
      if (score >= minScore) {
        scored.push({ item: bounded[index]!, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return {
      applied: true,
      results: scored.slice(0, topK),
    };
  } catch (error) {
    const detail =
      error instanceof Error && error.name === "AbortError"
        ? `timed out after ${timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : String(error);
    console.warn(
      `[rerank] Voyage rerank failed (${detail}); falling back to hybrid blend`,
    );
    return { applied: false, results: [] };
  } finally {
    clearTimeout(timer);
  }
}
