// Cloudflare Worker: storage + sharing backend for the Video & Image Review
// tool (feedback/video-review.html). A version can be a video or a still image.
//
// The unit of work is a SHOT, not a file. A shot holds many versions of the
// same piece of work, and notes belong to the version they were raised on but
// carry a status (open / wip / done) that outlives it. That is what stops an
// artist having to diff v1's feedback against v2's by hand.
//
// Storage: video bytes in R2, shot metadata + notes in KV, one KV key per note
// so two people commenting at once cannot overwrite each other.
//
// Deploy (dashboard, same pattern as font-match-proxy.js):
//   1. Compute -> Workers -> Create -> paste this file -> Deploy.
//   2. Settings -> Bindings:
//        - R2 bucket binding named  VIDEOS  -> a bucket you create first
//        - KV namespace binding named SHOTS  -> a namespace you create first
//   3. Copy the Worker's URL into API_BASE at the top of
//      feedback/video-review.html (replacing PLACEHOLDER_WORKER_URL).
//
// Deliberately narrow: this Worker only ever reads and writes shot records and
// video objects it created itself. There is no general file upload here.
//
// NOT YET BUILT (planned): passcode-protected shots. The metadata record
// already carries a `pass` field so adding it later is a check in one place,
// not a schema migration.

const ALLOWED_ORIGINS = [
  "https://mikeanderson0101.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
];

const MAX_VIDEO_BYTES = 600 * 1024 * 1024;  // 600 MB per version
const MAX_VERSIONS = 40;
const MAX_NOTE_CHARS = 4000;
const MAX_STROKES = 400;                    // per note, guards against giant payloads
const MAX_POINTS_PER_STROKE = 4000;
const STATUSES = ["open", "wip", "done"];

// Only video and raster images are stored and served back. Anything else
// (HTML, SVG, scripts) would be served from this Worker's own address, so it
// is refused rather than trusted.
function mediaType(t) {
  const s = String(t || "").toLowerCase().slice(0, 100);
  if (/^video\/[a-z0-9.+-]+$/.test(s)) return s;
  if (/^image\/[a-z0-9.+-]+$/.test(s) && s !== "image/svg+xml") return s;
  return null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(origin, true) });
    }

    // The video itself is fetched by a <video> element, not by script, so it
    // is served openly rather than being pinned to an allowed origin.
    const v = url.pathname.match(/^\/v\/([a-z0-9]{6,40})\/(\d{1,3})$/);
    if (v) return serveVideo(request, env, v[1], Number(v[2]));

    if (origin && !ALLOWED_ORIGINS.includes(origin)) {
      return json({ error: "origin not allowed" }, 403, origin);
    }

    try {
      return await route(request, env, url, origin);
    } catch (err) {
      return json({ error: String((err && err.message) || err) }, 500, origin);
    }
  },
};

async function route(request, env, url, origin) {
  const p = url.pathname;
  const method = request.method;
  let hit;

  // ---- Create a shot, with its first version(s) declared up front ----------
  if (p === "/api/shots" && method === "POST") {
    const body = await request.json();
    const incoming = Array.isArray(body.versions) ? body.versions.slice(0, MAX_VERSIONS) : [];
    if (!incoming.length) return json({ error: "a shot needs at least one version" }, 400, origin);
    for (const v of incoming) {
      if (!mediaType(v.contentType || "video/mp4")) {
        return json({ error: "only video and image files can be shared" }, 415, origin);
      }
      if (Number(v.size) > MAX_VIDEO_BYTES) {
        return json({ error: "a version is larger than the 600 MB limit" }, 413, origin);
      }
    }
    const id = newId();
    const shot = {
      id,
      title: clip(body.title || "Untitled shot", 120),
      createdAt: Date.now(),
      pass: null,                       // reserved for passcode support
      versions: incoming.map((v, i) => ({
        n: Number(v.n) || i + 1,
        name: clip(v.name || "v" + (i + 1), 200),
        duration: Number(v.duration) || 0,
        contentType: mediaType(v.contentType || "video/mp4"),
        size: Number(v.size) || 0,
        createdAt: Date.now(),
        ready: false,
      })),
    };
    await putShot(env, shot);
    return json({ id, versions: shot.versions.map((v) => v.n) }, 200, origin);
  }

  // ---- Read a shot: metadata, every version, every note --------------------
  if ((hit = p.match(/^\/api\/shots\/([a-z0-9]{6,40})$/)) && method === "GET") {
    const shot = await getShot(env, hit[1]);
    if (!shot) return json({ error: "not found" }, 404, origin);
    const list = await env.SHOTS.list({ prefix: "n:" + hit[1] + ":" });
    const notes = [];
    for (const k of list.keys) {
      const raw = await env.SHOTS.get(k.name);
      if (!raw) continue;
      const note = JSON.parse(raw);
      delete note.secret;                        // never leaves the Worker
      notes.push(note);
    }
    notes.sort((a, b) => a.t - b.t || a.v - b.v);
    return json({
      id: shot.id, title: shot.title, createdAt: shot.createdAt,
      versions: shot.versions, notes,
    }, 200, origin);
  }

  // ---- Rename a shot -------------------------------------------------------
  if ((hit = p.match(/^\/api\/shots\/([a-z0-9]{6,40})$/)) && method === "PATCH") {
    const shot = await getShot(env, hit[1]);
    if (!shot) return json({ error: "not found" }, 404, origin);
    const body = await request.json();
    if (typeof body.title === "string") shot.title = clip(body.title, 120);
    await putShot(env, shot);
    return json({ ok: true, title: shot.title }, 200, origin);
  }

  // ---- Add a version to an existing shot -----------------------------------
  if ((hit = p.match(/^\/api\/shots\/([a-z0-9]{6,40})\/versions$/)) && method === "POST") {
    const shot = await getShot(env, hit[1]);
    if (!shot) return json({ error: "not found" }, 404, origin);
    if (shot.versions.length >= MAX_VERSIONS) {
      return json({ error: "this shot already has " + MAX_VERSIONS + " versions" }, 409, origin);
    }
    const body = await request.json();
    if (!mediaType(body.contentType || "video/mp4")) {
      return json({ error: "only video and image files can be shared" }, 415, origin);
    }
    if (Number(body.size) > MAX_VIDEO_BYTES) {
      return json({ error: "video is larger than the 600 MB limit" }, 413, origin);
    }
    const n = Math.max(0, ...shot.versions.map((v) => v.n)) + 1;
    shot.versions.push({
      n,
      name: clip(body.name || "v" + n, 200),
      duration: Number(body.duration) || 0,
      contentType: mediaType(body.contentType || "video/mp4"),
      size: Number(body.size) || 0,
      createdAt: Date.now(),
      ready: false,
    });
    await putShot(env, shot);
    return json({ version: n }, 200, origin);
  }

  // ---- Upload: one shot, one version at a time -----------------------------
  const vnum = Number(url.searchParams.get("v"));

  if ((hit = p.match(/^\/api\/shots\/([a-z0-9]{6,40})\/video$/)) && method === "PUT") {
    const shot = await getShot(env, hit[1]);
    const ver = shot && shot.versions.find((v) => v.n === vnum);
    if (!ver) return json({ error: "no such shot or version" }, 404, origin);
    await env.VIDEOS.put(videoKey(hit[1], vnum), request.body, {
      httpMetadata: { contentType: ver.contentType },
    });
    return markReady(env, shot, ver, origin);
  }

  if ((hit = p.match(/^\/api\/shots\/([a-z0-9]{6,40})\/upload\/start$/)) && method === "POST") {
    const shot = await getShot(env, hit[1]);
    const ver = shot && shot.versions.find((v) => v.n === vnum);
    if (!ver) return json({ error: "no such shot or version" }, 404, origin);
    const mpu = await env.VIDEOS.createMultipartUpload(videoKey(hit[1], vnum), {
      httpMetadata: { contentType: ver.contentType },
    });
    return json({ uploadId: mpu.uploadId }, 200, origin);
  }

  if ((hit = p.match(/^\/api\/shots\/([a-z0-9]{6,40})\/upload\/part$/)) && method === "PUT") {
    const uploadId = url.searchParams.get("uploadId");
    const partNumber = Number(url.searchParams.get("part"));
    if (!uploadId || !partNumber) return json({ error: "missing uploadId or part" }, 400, origin);
    const mpu = env.VIDEOS.resumeMultipartUpload(videoKey(hit[1], vnum), uploadId);
    const part = await mpu.uploadPart(partNumber, await request.arrayBuffer());
    return json({ etag: part.etag, partNumber: part.partNumber }, 200, origin);
  }

  if ((hit = p.match(/^\/api\/shots\/([a-z0-9]{6,40})\/upload\/complete$/)) && method === "POST") {
    const shot = await getShot(env, hit[1]);
    const ver = shot && shot.versions.find((v) => v.n === vnum);
    if (!ver) return json({ error: "no such shot or version" }, 404, origin);
    const body = await request.json();
    const mpu = env.VIDEOS.resumeMultipartUpload(videoKey(hit[1], vnum), body.uploadId);
    await mpu.complete((body.parts || []).map((x) => ({
      partNumber: Number(x.partNumber),
      etag: x.etag,
    })));
    return markReady(env, shot, ver, origin);
  }

  // ---- Add a note ----------------------------------------------------------
  if ((hit = p.match(/^\/api\/shots\/([a-z0-9]{6,40})\/notes$/)) && method === "POST") {
    const id = hit[1];
    const shot = await getShot(env, id);
    if (!shot) return json({ error: "not found" }, 404, origin);
    const body = await request.json();
    const secret = newId();
    const note = {
      id: /^[A-Za-z0-9_-]{6,64}$/.test(String(body.id || "")) ? body.id : newId(),
      v: shot.versions.some((x) => x.n === Number(body.v)) ? Number(body.v) : shot.versions[0].n,
      t: Math.max(0, Number(body.t) || 0),
      text: clip(String(body.text || ""), MAX_NOTE_CHARS),
      author: clip(String(body.author || "Anonymous"), 40),
      strokes: sanitizeStrokes(body.strokes),
      status: STATUSES.includes(body.status) ? body.status : "open",
      createdAt: Date.now(),
      secret,
    };
    await env.SHOTS.put(noteKey(id, note), JSON.stringify(note));
    return json({ id: note.id, secret }, 200, origin);
  }

  // ---- Change a note's status ----------------------------------------------
  // Status is the shared state the whole team works from, so anyone with the
  // link may move a note along. Deleting still needs the author's secret.
  if ((hit = p.match(/^\/api\/shots\/([a-z0-9]{6,40})\/notes\/([A-Za-z0-9_-]{6,64})$/)) &&
      method === "PATCH") {
    const [, id, noteId] = hit;
    const body = await request.json();
    if (!STATUSES.includes(body.status)) return json({ error: "unknown status" }, 400, origin);
    const found = await findNote(env, id, noteId);
    if (!found) return json({ error: "not found" }, 404, origin);
    found.note.status = body.status;
    found.note.statusAt = Date.now();
    found.note.statusBy = clip(String(body.by || ""), 40);
    await env.SHOTS.put(found.key, JSON.stringify(found.note));
    return json({ ok: true, status: found.note.status }, 200, origin);
  }

  // ---- Delete a note -------------------------------------------------------
  if ((hit = p.match(/^\/api\/shots\/([a-z0-9]{6,40})\/notes\/([A-Za-z0-9_-]{6,64})$/)) &&
      method === "DELETE") {
    const [, id, noteId] = hit;
    const found = await findNote(env, id, noteId);
    if (!found) return json({ error: "not found" }, 404, origin);
    if (found.note.secret !== (url.searchParams.get("secret") || "")) {
      return json({ error: "not yours to delete" }, 403, origin);
    }
    await env.SHOTS.delete(found.key);
    return json({ ok: true }, 200, origin);
  }

  return json({ error: "no such endpoint" }, 404, origin);
}

// ---- Video streaming, with Range so the scrubber works ----------------------
async function serveVideo(request, env, id, vnum) {
  const object = await env.VIDEOS.get(videoKey(id, vnum), {
    range: request.headers,
    onlyIf: request.headers,
  });
  if (!object) return new Response("not found", { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "public, max-age=31536000, immutable");
  headers.set("access-control-allow-origin", "*");
  headers.set("x-content-type-options", "nosniff");

  if (!object.body) return new Response(null, { status: 304, headers });

  if (object.range && request.headers.has("range")) {
    const offset = object.range.offset ??
      (object.range.suffix != null ? object.size - object.range.suffix : 0);
    const length = object.range.length ??
      (object.range.suffix != null ? object.range.suffix : object.size - offset);
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
    headers.set("content-length", String(length));
    return new Response(object.body, { status: 206, headers });
  }

  headers.set("content-length", String(object.size));
  return new Response(object.body, { status: 200, headers });
}

// ---- Helpers ---------------------------------------------------------------
const videoKey = (id, vnum) => "video/" + id + "/v" + vnum;

// Notes are keyed per version and timecode so a KV prefix list comes back in a
// sensible order, and so concurrent writers never touch the same key.
const noteKey = (id, note) =>
  "n:" + id + ":" + String(note.v).padStart(3, "0") + ":" +
  String(Math.round(note.t * 1000)).padStart(10, "0") + ":" + note.id;

async function getShot(env, id) {
  const raw = await env.SHOTS.get("shot:" + id);
  return raw ? JSON.parse(raw) : null;
}
function putShot(env, shot) {
  return env.SHOTS.put("shot:" + shot.id, JSON.stringify(shot));
}

async function findNote(env, id, noteId) {
  const list = await env.SHOTS.list({ prefix: "n:" + id + ":" });
  for (const k of list.keys) {
    if (!k.name.endsWith(":" + noteId)) continue;
    const raw = await env.SHOTS.get(k.name);
    if (raw) return { key: k.name, note: JSON.parse(raw) };
  }
  return null;
}

async function markReady(env, shot, ver, origin) {
  ver.ready = true;
  await putShot(env, shot);
  return json({ ok: true, version: ver.n }, 200, origin);
}

// Strokes arrive as fractions of the frame. Clamp and trim them so a bad or
// hostile payload can't store something enormous.
function sanitizeStrokes(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const s of input.slice(0, MAX_STROKES)) {
    if (!s || !Array.isArray(s.p)) continue;
    const pts = [];
    for (const pt of s.p.slice(0, MAX_POINTS_PER_STROKE)) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      pts.push([clamp01(pt[0]), clamp01(pt[1])]);
    }
    if (!pts.length) continue;
    out.push({
      c: /^#[0-9a-fA-F]{3,8}$/.test(String(s.c)) ? s.c : "#ff3b30",
      w: Math.min(40, Math.max(1, Number(s.w) || 5)),
      p: pts,
    });
  }
  return out;
}
function clamp01(n) {
  const v = Number(n);
  return !isFinite(v) ? 0 : Math.min(1, Math.max(0, Math.round(v * 10000) / 10000));
}
function clip(s, n) { return String(s).slice(0, n); }

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

function cors(origin, preflight) {
  const h = {
    "access-control-allow-origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "access-control-allow-headers": "content-type",
    "vary": "Origin",
  };
  if (preflight) h["access-control-max-age"] = "86400";
  return h;
}

function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "content-type": "application/json", ...cors(origin) },
  });
}
