import { describe, expect, test, vi } from "vitest";

import {
  buildFactRerankCandidate,
  buildRerankQuery,
  buildThoughtRerankCandidate,
  formatRerankDocument,
  RERANK_INSTRUCTION,
  RERANK_MIN_SCORE,
  rerankCandidates,
  truncateRerankSnippet,
  VOYAGE_RERANK_MODEL,
  VOYAGE_RERANK_URL,
  type RerankCandidate,
} from "./rerank";

const sampleCandidates: RerankCandidate[] = [
  {
    id: "fact-dinner",
    kind: "fact",
    text: "Peter — dinner_reservation: Oct 23 at 7pm.",
    createdAt: Date.UTC(2026, 9, 20),
  },
  {
    id: "thought-bakeoff",
    kind: "thought",
    text: "[decision] Stay on AI Brain after GBrain bake-off — fix retrieval blend and embeddings.",
    createdAt: Date.UTC(2026, 8, 4),
  },
  {
    id: "thought-pinecone",
    kind: "thought",
    text: "[decision] Use Pinecone for forum semantic search instead of Neon pgvector.",
    createdAt: Date.UTC(2026, 8, 4),
  },
];

describe("Voyage Stage-2 reranker", () => {
  test("fails soft when VOYAGE_API_KEY is missing without calling fetch", async () => {
    const fetchFn = vi.fn();
    const outcome = await rerankCandidates(
      "Why did we decide not to switch memory systems?",
      sampleCandidates,
      { apiKey: undefined, fetchFn: fetchFn as unknown as typeof fetch },
    );

    expect(outcome).toEqual({ applied: false, results: [] });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test("sends instruction-steered Voyage rerank-2.5 payload, reorders jointly, and drops below minScore", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn = vi.fn(async (url: string, init?: { body?: string }) => {
      calls.push({
        url,
        body: JSON.parse(init?.body ?? "{}") as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          data: [
            { index: 1, relevance_score: 0.91 },
            { index: 2, relevance_score: 0.34 },
            // Below RERANK_MIN_SCORE (0.25) -> dropped cleanly
            { index: 0, relevance_score: 0.08 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const outcome = await rerankCandidates(
      "Why did we keep our own memory platform?",
      sampleCandidates,
      {
        apiKey: "pa-test-key",
        topK: 5,
        fetchFn: fetchFn as unknown as typeof fetch,
      },
    );

    expect(outcome.applied).toBe(true);
    expect(outcome.results.map((r) => [r.item.id, r.score])).toEqual([
      ["thought-bakeoff", 0.91],
      ["thought-pinecone", 0.34],
    ]);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(VOYAGE_RERANK_URL);
    expect(calls[0]!.body).toMatchObject({
      model: VOYAGE_RERANK_MODEL,
      query: buildRerankQuery("Why did we keep our own memory platform?"),
      top_k: 3,
      return_documents: false,
      truncation: true,
    });
    expect(String(calls[0]!.body.query)).toContain(RERANK_INSTRUCTION);
    expect(calls[0]!.body.documents).toEqual(
      sampleCandidates.map(formatRerankDocument),
    );
  });

  test("returns applied=true with empty results when every candidate falls below minScore (abstention)", async () => {
    const fetchFn = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          data: [
            { index: 0, relevance_score: RERANK_MIN_SCORE - 0.1 },
            { index: 1, relevance_score: 0.04 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const outcome = await rerankCandidates(
      "What high school did I attend?",
      sampleCandidates.slice(0, 2),
      {
        apiKey: "pa-test-key",
        topK: 5,
        fetchFn: fetchFn as unknown as typeof fetch,
      },
    );

    expect(outcome).toEqual({ applied: true, results: [] });
  });

  test("falls back cleanly on HTTP error or timeout", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const errorFetch = vi.fn(
        async () =>
          new Response("rate limited", {
            status: 429,
            statusText: "Too Many Requests",
          }),
      );
      const onError = await rerankCandidates("test query", sampleCandidates, {
        apiKey: "pa-test-key",
        fetchFn: errorFetch as unknown as typeof fetch,
      });
      expect(onError).toEqual({ applied: false, results: [] });

      const slowFetch = vi.fn(
        (_url: string, init?: { signal?: AbortSignal }) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          }),
      );
      const onTimeout = await rerankCandidates("test query", sampleCandidates, {
        apiKey: "pa-test-key",
        timeoutMs: 20,
        fetchFn: slowFetch as unknown as typeof fetch,
      });
      expect(onTimeout).toEqual({ applied: false, results: [] });
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("builds identical rerank candidates from pre-truncated MCP snippets and raw eval content", () => {
    const longContent = "A".repeat(300);
    const createdAt = Date.UTC(2026, 8, 4);
    const fromMcp = buildThoughtRerankCandidate({
      id: "thought-1",
      type: "decision",
      summary: "Keep Convex",
      topics: ["ai-brain", "search"],
      snippet: truncateRerankSnippet(longContent),
      createdAt,
    });
    const fromEval = buildThoughtRerankCandidate({
      id: "thought-1",
      type: "decision",
      summary: "Keep Convex",
      topics: ["ai-brain", "search"],
      content: longContent,
      createdAt,
    });
    expect(fromEval).toEqual(fromMcp);
    expect(formatRerankDocument(fromEval)).toBe(formatRerankDocument(fromMcp));

    const factCandidate = buildFactRerankCandidate({
      id: "fact-1",
      statement: "Peter — home_city: Friday Harbor.",
      createdAt,
    });
    expect(formatRerankDocument(factCandidate)).toBe(
      "[fact (2026-09-04)] Peter — home_city: Friday Harbor.",
    );
  });
});
