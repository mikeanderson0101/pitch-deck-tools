// Cloudflare Worker: secure proxy for the Font Match Finder tool.
//
// This exists so the Anthropic API key never touches the browser. The static
// site (public, on GitHub Pages) calls this Worker; the Worker holds the key
// as an encrypted secret and is the only thing that talks to api.anthropic.com.
//
// Deploy: paste this file's contents into a new Worker in the Cloudflare
// dashboard (Compute -> Workers -> Create -> paste -> Deploy), then add a
// secret named ANTHROPIC_API_KEY under that Worker's Settings -> Variables and
// Secrets -> Add, with type "Secret" (not a plain-text variable).
//
// Deliberately locked down beyond "just add CORS":
//   - Only the production site's origin may call this.
//   - The prompt, model, and max_tokens are fixed here, not sent by the
//     client -- so this endpoint can only ever be used for font matching,
//     never as a general-purpose proxy to your API key for arbitrary prompts.
//   - Payload size is capped.

const ALLOWED_ORIGINS = ["https://mikeanderson0101.github.io"];
const MAX_BASE64_LENGTH = 8_000_000; // ~6MB of actual image data

// Claude names a font; nothing guarantees the name is a real Google Fonts
// family. Every name is checked against the live catalog before it reaches the
// page, so an invented family is reported rather than quietly rendering as the
// browser's default face.
const FONTS_METADATA_URL = "https://fonts.google.com/metadata/fonts";
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000; // 6h, matching the Deck Generator
let catalogCache = { index: null, fetchedAt: 0 };

const FONT_MATCH_PROMPT = `You are a typography expert helping someone replicate a design's typography in Google Slides. Look at the attached image.

First, determine how many DISTINCT fonts are visibly used in it:
- If it's a single font sample (one typeface shown on its own, no other styles for context), treat this as ONE detected font with role "unknown".
- If it's an existing design that already combines multiple type styles (a slide, poster, webpage, moodboard, etc.), identify EACH distinct font actually present and its role in that design: "header", "body", "subtext" (captions/labels/fine print), or "unknown" if a role isn't clear.

MATCH BY STRUCTURE, NOT BY VIBE. For each distinct font, write the "analysis" field FIRST and let it choose the family:
  a) WIDTH CLASS FIRST — the most commonly botched property. Compare the width of a capital O or M to its height. Roughly as wide as tall, or wider, means normal/wide: geometric and grotesque families like Poppins, Montserrat, Raleway, Work Sans, Inter, Manrope, Figtree, Outfit, Jost, DM Sans, Rubik, Nunito Sans. Visibly narrower than tall means condensed: only then reach for Oswald, Anton, Bebas Neue, Archivo Narrow, Barlow Condensed, Fjalla One. NEVER answer a wide geometric headline with a condensed face — a wide, circular, evenly-weighted display line is Poppins or Montserrat at a heavy weight, NOT Anton or Oswald.
  b) BOWL SHAPE — a perfectly circular O with a single-storey a means geometric (Poppins, Jost, Outfit, Questrial). A slightly oval O with a double-storey a means grotesque or neo-grotesque (Inter, Roboto, Work Sans, Archivo, Manrope).
  c) SERIFS AND CONTRAST — bracketed serifs with high stroke contrast means Playfair Display, Lora, Cormorant Garamond, EB Garamond; blocky slabs mean Roboto Slab, Zilla Slab, Bitter.
  d) ONE FAMILY, MANY WEIGHTS — designs very often set the headline and the body in the SAME family at different weights. If the letterforms share a skeleton, name the same family for both and let weight and size differ. Do not invent a second family just because one line is bigger.

Then produce a "pairing" -- the header/body/subtext trio to actually use for a matching Google Slides theme:
- If you detected multiple fonts with clear roles, use those real matched fonts directly in the corresponding pairing roles (don't invent substitutes).
- If you only detected one font, or roles were unclear, build a complementary pairing yourself around the best match, choosing genuinely available Google Fonts that work well together.

Respond with ONLY valid JSON, no markdown fences, no preamble. Output it MINIFIED — a single line, no indentation or newlines. Use the bare family name with no weight or style suffix ("Poppins", never "Poppins Bold"). Match this exact shape:
{
  "analysis": "2-3 sentence description of what's in the image and how many distinct fonts were found",
  "detected": [
    {
      "role": "header, body, subtext, or unknown",
      "analysis": "structural read of THIS font: classification, width class, weight, stroke contrast, bowl shape, terminals, x-height",
      "match": {"name": "Exact Google Font family name", "confidence": "High/Medium/Low", "reason": "1 sentence on why it matches"}
    }
  ],
  "pairing": {
    "header": {"font": "Exact Google Font family name", "sample": "A short headline using this font"},
    "body": {"font": "Exact Google Font family name", "sample": "A sentence of body copy set in this font, one or two lines."},
    "subtext": {"font": "Exact Google Font family name", "sample": "A short caption or label line in this font."}
  }
}

"detected" should have one entry per distinct font actually found in the image (typically 1-4). Any family genuinely on Google Fonts is fair game — the names above are orientation, not a menu, and every name is validated against the live catalog before use.`;

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json",
  };
}

function jsonResponse(body, status, origin) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders(origin) });
}

// ---------------------------------------------------------------------------
// GOOGLE FONTS CATALOG
// ---------------------------------------------------------------------------

function normalizeFontKey(name) {
  return String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

const FONT_STYLE_WORDS = [
  "thin", "extralight", "ultralight", "light", "regular", "normal", "book",
  "medium", "semibold", "demibold", "bold", "extrabold", "ultrabold", "black",
  "heavy", "italic", "oblique", "condensed", "expanded",
];

/** { normalizedKey -> canonical family name }, cached per isolate for 6h. */
async function googleFontIndex() {
  const now = Date.now();
  if (catalogCache.index && now - catalogCache.fetchedAt < CATALOG_TTL_MS) {
    return catalogCache.index;
  }
  try {
    const txt = await (await fetch(FONTS_METADATA_URL)).text();
    // Google prefixes this endpoint with an XSSI guard.
    const data = JSON.parse(txt.replace(/^\)\]\}'/, ""));
    const index = {};
    (data.familyMetadataList || []).forEach((f) => {
      if (f && f.family) index[normalizeFontKey(f.family)] = f.family;
    });
    if (Object.keys(index).length) {
      catalogCache = { index, fetchedAt: now };
      return index;
    }
  } catch (e) {
    // Fall through — an unreachable catalog must not break the whole lookup.
  }
  return catalogCache.index || null;
}

/**
 * Resolves a requested family to a real Google Fonts family name.
 * { family, matched, unverified?, approximate? } — family is null when nothing
 * plausible matched, so the caller can report it instead of shipping a name
 * the browser will silently ignore.
 */
function resolveGoogleFont(requested, index) {
  const out = { requested: requested || "", family: null, matched: false };
  if (!requested) return out;

  // Catalog unreachable: pass the name through unvalidated and say so.
  if (!index) {
    return { ...out, family: requested, matched: true, unverified: true };
  }

  const key = normalizeFontKey(requested);
  if (index[key]) return { ...out, family: index[key], matched: true };

  // "Poppins Bold" / "Roboto Condensed Light" -> peel trailing style words.
  const words = String(requested).trim().split(/\s+/);
  while (words.length > 1 && FONT_STYLE_WORDS.includes(words[words.length - 1].toLowerCase())) {
    words.pop();
    const trimmed = index[normalizeFontKey(words.join(" "))];
    if (trimmed) return { ...out, family: trimmed, matched: true };
  }

  // Last resort: a catalog family that shares a prefix (catches "Archivo
  // Black" -> "Archivo", while correctly failing "Helvetica Neue").
  for (const k of Object.keys(index)) {
    if (k.indexOf(key) === 0 || key.indexOf(k) === 0) {
      return { ...out, family: index[k], matched: true, approximate: true };
    }
  }
  return out;
}

/** Rewrites every font name in the spec to a validated family, in place. */
function validateSpecFonts(spec, index) {
  const applied = {};
  const unmatched = [];
  let unverified = false;

  const fix = (obj, key) => {
    const name = obj && obj[key];
    if (!name) return;
    const r = resolveGoogleFont(name, index);
    if (r.family) {
      obj[key] = r.family;
      applied[r.family] = true;
      if (r.unverified) unverified = true;
    } else {
      unmatched.push(name);
      delete obj[key];
    }
  };

  (spec.detected || []).forEach((d) => fix(d && d.match, "name"));
  ["header", "body", "subtext"].forEach((role) => fix(spec.pairing && spec.pairing[role], "font"));

  return { applied: Object.keys(applied).sort(), unmatched, unverified };
}

/** Strips ```json fences and any stray prose around the JSON object. */
function stripJsonFences(text) {
  let t = String(text).trim();
  t = t.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const first = t.indexOf("{");
  const last = t.lastIndexOf("}");
  if (first !== -1 && last > first) t = t.slice(first, last + 1);
  return t;
}

// ---------------------------------------------------------------------------

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders(origin) });
    }
    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405, origin);
    }

    // CORS handles browser-enforced restriction; this is the server-side
    // enforcement so a non-browser client (curl, another server) can't just
    // skip the preflight and call in directly.
    if (!ALLOWED_ORIGINS.includes(origin)) {
      return jsonResponse({ error: "Forbidden" }, 403, origin);
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return jsonResponse({ error: "Invalid JSON body" }, 400, origin);
    }

    const { mediaType, base64Data } = body || {};
    if (!mediaType || !base64Data || typeof mediaType !== "string" || !mediaType.startsWith("image/")) {
      return jsonResponse({ error: "Expected { mediaType, base64Data } with an image mediaType" }, 400, origin);
    }
    if (base64Data.length > MAX_BASE64_LENGTH) {
      return jsonResponse({ error: "Image too large" }, 413, origin);
    }
    if (!env.ANTHROPIC_API_KEY) {
      return jsonResponse({ error: "Server misconfigured: missing ANTHROPIC_API_KEY secret" }, 500, origin);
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
          max_tokens: 4096,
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
      return jsonResponse({ error: "Could not reach the Claude API" }, 502, origin);
    }

    if (!anthropicResp.ok) {
      const detail = await anthropicResp.text();
      return jsonResponse({ error: "Claude API error", detail: detail.slice(0, 300) }, 502, origin);
    }

    const data = await anthropicResp.json();

    // Collect EVERY text block rather than assuming content[0] is one — a
    // non-text block in first position would otherwise yield an empty string
    // and surface as a bogus "could not parse" with nothing to show.
    const blocks = data.content || [];
    const raw = blocks
      .filter((b) => b && b.type === "text" && b.text)
      .map((b) => b.text)
      .join("");

    if (!raw) {
      const kinds = blocks.map((b) => (b && b.type) || "?").join(", ") || "none";
      return jsonResponse(
        { error: `Claude returned no text content (blocks: ${kinds}; stop_reason: ${data.stop_reason || "unknown"})` },
        502, origin
      );
    }

    let parsed;
    try {
      parsed = JSON.parse(stripJsonFences(raw));
    } catch (e) {
      if (data.stop_reason === "max_tokens") {
        return jsonResponse(
          { error: `Claude ran out of output space describing this image (${raw.length} chars). Try a simpler or less text-dense image.` },
          502, origin
        );
      }
      return jsonResponse({ error: "Could not parse Claude's response as JSON", raw: raw.slice(0, 300) }, 502, origin);
    }

    parsed.fonts = validateSpecFonts(parsed, await googleFontIndex());
    return jsonResponse(parsed, 200, origin);
  },
};
