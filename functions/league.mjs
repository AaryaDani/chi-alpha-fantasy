/**
 * league.mjs — the shared league, stored in Netlify Blobs.
 *
 * The app used to keep everything in localStorage, which is per browser and per origin:
 * fourteen people meant fourteen private leagues that never saw each other. This holds
 * one copy server-side so everyone reads and writes the same thing.
 *
 *   GET  /api/league?season=2027&code=XXXX   -> { ok, exists, etag, state, updatedAt, by }
 *   POST /api/league   { code, season, etag, by, state }
 *        200 { ok, etag }            written
 *        409 { conflict, etag, state } somebody wrote first; here is the current copy
 *
 * The etag is how concurrent edits are caught. A client sends back the etag it last read;
 * if the stored copy has moved on, the write is refused rather than silently overwriting
 * someone's pick. Netlify Blobs is last-write-wins without this.
 *
 * Setup: Netlify UI -> Site configuration -> Environment variables -> LEAGUE_CODE.
 * Everyone in the league types that code once. Without it set, the endpoint refuses to
 * serve, because an open read/write URL on a public site is an invitation to vandalism.
 */

import { getStore } from "@netlify/blobs";

const STORE_NAME = "chi-alpha-fantasy";
const MAX_BYTES = 600 * 1024;          // a 7-team, 8-league season is well under this

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type",
      "access-control-allow-methods": "GET,POST,OPTIONS"
    }
  });
}

/** Compare without leaking length or position through timing. */
function codeMatches(given, expected) {
  const a = String(given || "");
  const b = String(expected || "");
  if (!b) return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function seasonKey(raw) {
  const s = String(raw || "2027").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  return "league-" + (s || "2027");
}

export default async (req) => {
  if (req.method === "OPTIONS") return json({ ok: true });

  const url = new URL(req.url);
  const expected = process.env.LEAGUE_CODE || "";

  if (!expected) {
    return json({
      ok: false,
      error: "LEAGUE_CODE is not set on this site. Add it under Site configuration -> " +
             "Environment variables, redeploy, then share that code with the league."
    }, 503);
  }

  const store = getStore(STORE_NAME);

  if (req.method === "GET") {
    if (!codeMatches(url.searchParams.get("code"), expected)) {
      return json({ ok: false, error: "That league code is wrong." }, 401);
    }
    const key = seasonKey(url.searchParams.get("season"));
    try {
      const res = await store.getWithMetadata(key, { type: "json", consistency: "strong" });
      if (!res) return json({ ok: true, exists: false, etag: null, state: null });
      return json({
        ok: true,
        exists: true,
        etag: res.etag || null,
        updatedAt: (res.metadata && res.metadata.updatedAt) || null,
        by: (res.metadata && res.metadata.by) || null,
        state: res.data
      });
    } catch (e) {
      return json({ ok: false, error: "Could not read the league: " + e.message }, 500);
    }
  }

  if (req.method === "POST" || req.method === "PUT") {
    let body;
    try { body = await req.json(); }
    catch { return json({ ok: false, error: "The body was not JSON." }, 400); }

    if (!codeMatches(body.code, expected)) {
      return json({ ok: false, error: "That league code is wrong." }, 401);
    }
    if (!body.state || typeof body.state !== "object") {
      return json({ ok: false, error: "No league state in the body." }, 400);
    }

    const key = seasonKey(body.season);
    const size = JSON.stringify(body.state).length;
    if (size > MAX_BYTES) {
      return json({ ok: false, error: `That league is ${Math.round(size / 1024)}KB, over the limit.` }, 413);
    }

    const opts = {
      metadata: {
        updatedAt: new Date().toISOString(),
        by: String(body.by || "someone").slice(0, 40)
      }
    };
    // no etag means "I believe nothing is stored yet" — so only create, never overwrite
    if (body.etag) opts.onlyIfMatch = body.etag;
    else opts.onlyIfNew = true;

    try {
      const written = await store.setJSON(key, body.state, opts);
      if (written && written.modified === false) {
        const cur = await store.getWithMetadata(key, { type: "json", consistency: "strong" });
        return json({
          ok: false,
          conflict: true,
          error: "Someone else saved first.",
          etag: cur ? cur.etag || null : null,
          updatedAt: cur && cur.metadata ? cur.metadata.updatedAt || null : null,
          by: cur && cur.metadata ? cur.metadata.by || null : null,
          state: cur ? cur.data : null
        }, 409);
      }
      return json({ ok: true, etag: written ? written.etag || null : null, savedAt: opts.metadata.updatedAt });
    } catch (e) {
      return json({ ok: false, error: "Could not save the league: " + e.message }, 500);
    }
  }

  return json({ ok: false, error: "Use GET or POST." }, 405);
};

export const config = { path: "/api/league" };
