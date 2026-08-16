// Cloudflare Worker: secure proxy for the Font Match Finder tool.
//
// This exists so the Anthropic API key never touches the browser. The static
// site (public, on GitHub Pages) calls this Worker; the Worker holds the key
// as an encrypted secret and is the only thing that talks to api.anthropic.com.
//
// Deploy: paste this file's contents into a new Worker in the Cloudflare
// dashboard (Workers & Pages -> Create -> Create Worker -> paste -> Deploy),
// then add a secret named ANTHROPIC_API_KEY under that Worker's
// Settings -> Variables -> "Add secret" (not a plain-text variable).
//
// Deliberately locked down beyond "just add CORS":
//   - Only the production site's origin may call this.
//   - The prompt, model, and max_tokens are fixed here, not sent by the
//     client -- so this endpoint can only ever be used for font matching,
//     never as a general-purpose proxy to your API key for arbitrary prompts.
//   - Payload size is capped.

const ALLOWED_ORIGIN = "https://mikeanderson0101.github.io";
const MAX_BASE64_LENGTH = 8_000_000; // ~6MB of actual image data

const FONT_MATCH_PROMPT = `You are a typography expert. Look at the attached image, which shows a sample of a font. Identify the font's structural characteristics (classification, weight, contrast, x-height, terminals, letterforms, mood) and find the closest matches available on Google Fonts.

Respond with ONLY valid JSON, no markdown fences, no preamble, matching this exact shape:
{
  "analysis": "2-3 sentence description of the font's visual characteristics",
  "matches": [
    {"name": "Exact Google Font family name", "confidence": "High/Medium/Low", "reason": "1 sentence on why it matches"},
    {"name": "...", "confidence": "...", "reason": "..."},
    {"name": "...", "confidence": "...", "reason": "..."}
  ],
  "pairing": {
    "header": {"font": "Exact Google Font family name", "sample": "A short headline using this font"},
    "body": {"font": "Exact Google Font family name", "sample": "A sentence of body copy set in this font, one or two lines."},
    "subtext": {"font": "Exact Google Font family name", "sample": "A short caption or label line in this font."}
  }
}

Give 3 matches ordered best to worst. The pairing should be built around the best match (it can be the header font itself, or a complementary family) and use fonts genuinely available on Google Fonts.`;

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json",
  };
}

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders() });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders() });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    // CORS handles browser-enforced restriction; this is the server-side
    // enforcement so a non-browser client (curl, another server) can't just
    // skip the preflight and call in directly.
    if (request.headers.get("Origin") !== ALLOWED_ORIGIN) {
      return jsonResponse({ error: "Forbidden" }, 403);
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }

    const { mediaType, base64Data } = body || {};
    if (!mediaType || !base64Data || typeof mediaType !== "string" || !mediaType.startsWith("image/")) {
      return jsonResponse({ error: "Expected { mediaType, base64Data } with an image mediaType" }, 400);
    }
    if (base64Data.length > MAX_BASE64_LENGTH) {
      return jsonResponse({ error: "Image too large" }, 413);
    }

    if (!env.ANTHROPIC_API_KEY) {
      return jsonResponse({ error: "Server misconfigured: missing ANTHROPIC_API_KEY secret" }, 500);
    }

    let anthropicResp;
    try {
      anthropicResp = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "claude-sonnet-5",
          max_tokens: 1024,
          messages: [
            {
              role: "user",
              content: [
                { type: "image", source: { type: "base64", media_type: mediaType, data: base64Data } },
                { type: "text", text: FONT_MATCH_PROMPT },
              ],
            },
          ],
        }),
      });
    } catch (e) {
      return jsonResponse({ error: "Could not reach the Claude API" }, 502);
    }

    if (!anthropicResp.ok) {
      const detail = await anthropicResp.text();
      return jsonResponse({ error: "Claude API error", detail }, 502);
    }

    const data = await anthropicResp.json();
    const textBlock = (data.content || []).find((b) => b.type === "text");
    if (!textBlock) {
      return jsonResponse({ error: "No text response from Claude" }, 502);
    }

    let parsed;
    try {
      const cleaned = textBlock.text.replace(/```json|```/g, "").trim();
      parsed = JSON.parse(cleaned);
    } catch (e) {
      return jsonResponse({ error: "Could not parse Claude's response as JSON", raw: textBlock.text }, 502);
    }

    return jsonResponse(parsed, 200);
  },
};
