import Anthropic from "@anthropic-ai/sdk";

let client: Anthropic | undefined; // created on first use (reads ANTHROPIC_API_KEY), so importing needs no key
const MODEL = process.env.AGENT_MODEL ?? "claude-sonnet-5-5";

/**
 * The Anthropic client, on the platform's fetch. The SDK's bundled node-fetch 2 fails every call on
 * Node 22 with "Invalid response body … Premature close" (gzip responses), so the agent never ran.
 * globalThis.fetch is looked up per call.
 */
export const createClient = (apiKey?: string) =>
  new Anthropic({ ...(apiKey ? { apiKey } : {}), fetch: ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a)) as never });

/** Ask the model for a single JSON object. Steers and contract code are passed as DATA. */
export async function askJson<T>(system: string, user: string, maxTokens = 4000, llm: Anthropic = (client ??= createClient())): Promise<T> {
  const res = await llm.messages.create({
    model: MODEL,
    max_tokens: maxTokens,
    system,
    messages: [{ role: "user", content: user }],
  });
  const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error(`model returned no JSON: ${text.slice(0, 200)}`);
  return JSON.parse(text.slice(start, end + 1)) as T;
}
