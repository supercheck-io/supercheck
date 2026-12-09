/**
 * Domain verification for the Supercheck ChatGPT plugin. OpenAI fetches this URL on the MCP host and expects
 * the exact token as plain text. The token is public by design: anyone can read it here.
 */
export const OPENAI_APPS_CHALLENGE = "ml75RX5wSbSLJwT-qL8F005Il4JpRtc0HCk64ZeRYlk";

export function GET() {
  return new Response(OPENAI_APPS_CHALLENGE, {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}
