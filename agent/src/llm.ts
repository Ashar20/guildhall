import Anthropic from "@anthropic-ai/sdk";

let client: Anthropic | undefined; // created on first use (reads ANTHROPIC_API_KEY), so importing needs no key
const MODEL = process.env.AGENT_MODEL ?? "claude-sonnet-5-5";

/** Ask the model for a single JSON object. Steers and contract code are passed as DATA. */
export async function askJson<T>(system: string, user: string, maxTokens = 4000): Promise<T> {
  client ??= new Anthropic();
  const res = await client.messages.create({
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
