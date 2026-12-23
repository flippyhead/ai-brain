/** Test support: a stubbed router model for the `remember` pipeline. */
import { vi } from "vitest";

/** What the router model was shown, as parsed from its user message. */
export type RouterRequest = {
  knownEntities: Array<{
    key: string;
    kind: string;
    name: string;
    isMe?: boolean;
  }>;
  existingFacts: Array<{ id: string; statement: string }>;
  [field: string]: unknown;
};

export type RawRouteItem = Record<string, unknown>;

const EMPTY_ITEM: RawRouteItem = {
  kind: "fact",
  domains: ["family"],
  reviewAt: null,
  validFrom: null,
  validTo: null,
  subject: null,
  predicate: null,
  value: null,
  cardinality: null,
  changeKind: null,
  changeReason: null,
  thoughtContent: null,
  thoughtType: null,
  linkedEntities: [],
  question: null,
  reason: null,
  citedId: null,
};

export function routeItem(overrides: RawRouteItem): RawRouteItem {
  return { ...EMPTY_ITEM, ...overrides };
}

export function rawEntity(name: string, key: string | null, kind = "person") {
  return { key, kind, name, aliases: [] };
}

export function rawEntityValue(entity: ReturnType<typeof rawEntity>) {
  return { ...rawTextValue(null), type: "entity", entity };
}

export function rawTextValue(text: string | null) {
  return {
    type: "text",
    text,
    date: null,
    number: null,
    unit: null,
    boolean: null,
    entity: null,
  };
}

/**
 * Answers embedding calls with a fixed vector and router calls with whatever
 * `route` returns for the context the model was sent. Returns those contexts.
 */
export function stubRouter(
  route: (request: RouterRequest) => RawRouteItem[],
): RouterRequest[] {
  process.env.OPENAI_API_KEY = "test-openai-key";
  process.env.ANTHROPIC_API_KEY = "test-anthropic-key";
  const requests: RouterRequest[] = [];
  const vector = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
  const reply = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const target = String(url);
    if (target.includes("openai.com")) {
      return reply({ data: [{ embedding: vector }] });
    }
    if (!target.includes("anthropic.com")) {
      throw new Error(`Unexpected fetch URL: ${target}`);
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      system?: string;
      messages: Array<{ content: string }>;
    };
    if (!body.system?.includes("You route plain-language user notes")) {
      throw new Error("Only router calls are stubbed");
    }
    const message = body.messages[0]!.content;
    const request = JSON.parse(
      message.slice(message.indexOf("{"), message.lastIndexOf("}") + 1),
    ) as RouterRequest;
    requests.push(request);
    return reply({
      content: [
        { type: "text", text: JSON.stringify({ items: route(request) }) },
      ],
    });
  });
  return requests;
}
