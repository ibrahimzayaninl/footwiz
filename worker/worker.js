/*
 * FootWiz smart answer check: a Cloudflare Worker between the game and Qdrant.
 *
 * The game calls POST /check only when its own typo check finds no player.
 * The Worker turns the typed text into a "spelling" vector, asks Qdrant for the
 * closest player names, and answers accept, suggest ("did you mean") or reject.
 * The Qdrant URL and API key live only here, as Worker secrets.
 *
 * Settings (Cloudflare dashboard > Worker > Settings > Variables and secrets):
 *   QDRANT_URL       secret  e.g. https://xxxx.eu-central-1-0.aws.cloud.qdrant.io:6333
 *   QDRANT_KEY       secret  Qdrant API key
 *   ADMIN_TOKEN      secret  any long random string; protects /admin/* routes
 *   ALLOWED_ORIGINS  text    https://ibrahimzayaninl.github.io
 *   DATA_URL         text    https://ibrahimzayaninl.github.io/footwiz/data/players.json
 *   DENSE_MODEL      text    optional, e.g. intfloat/multilingual-e5-small (Qdrant Cloud Inference)
 *
 * Routes:
 *   POST /check                    {"text":"Lewandoski"} -> {"verdict","id","name","score"}
 *   GET  /admin/load?token=...     (re)builds the Qdrant collection from DATA_URL
 *   GET  /admin/eval?token=...     runs the test set against Qdrant and reports
 *   GET  /health                   pings Qdrant
 * A daily cron (wrangler.toml) pings Qdrant so the free cluster is not suspended.
 */

export const COLLECTION = "footwiz_names";
export const ACCEPT = 0.66;  // accept outright at or above this score...
export const MARGIN = 0.15;  // ...when the runner-up player is at least this far behind
export const SUGGEST = 0.42; // between SUGGEST and ACCEPT: "Did you mean ...?"

/* ---------- Spelling vector ---------- */

const SPECIAL = { "ø": "o", "æ": "ae", "œ": "oe", "ß": "ss", "ł": "l", "đ": "d", "ı": "i", "þ": "th" };

/** Lowercase, strip accents and punctuation, keep single spaces. */
export function plain(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[øæœßłđıþ]/g, (c) => SPECIAL[c])
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A rough "sounds like" form, so Lewandoski, Ronaldino, Neimar and Modrich land near the real name. */
export function sound(s) {
  return plain(s)
    .split(" ")
    .map((w) =>
      w
        .replace(/szcz/g, "shch")
        .replace(/sch/g, "sh")
        .replace(/sz/g, "sh")
        .replace(/cz/g, "ch")
        .replace(/ich$/, "ic")
        .replace(/ois$/, "wa")
        .replace(/ij/g, "i")
        .replace(/ph/g, "f")
        .replace(/ch/g, "\u0001")
        .replace(/sh/g, "\u0002")
        .replace(/([^\u0001\u0002])h/g, "$1")
        .replace(/h$/, "")
        .replace(/ck|q|c/g, "k")
        .replace(/\u0001/g, "ch")
        .replace(/\u0002/g, "sh")
        .replace(/au/g, "o")
        .replace(/ou/g, "u")
        .replace(/ei/g, "ai")
        .replace(/w/g, "v")
        .replace(/y/g, "i")
        .replace(/(.)\1+/g, "$1")
    )
    .join(" ");
}

function fnv(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function grams(word, n) {
  const w = "_" + word + "_";
  const out = [];
  for (let i = 0; i + n <= w.length; i++) out.push(w.slice(i, i + n));
  return out;
}

/**
 * Sparse vector: letter groups of the "sounds like" form (weight 1), of the
 * plain spelling (weight 0.5), and of the name with spaces removed (0.5), so
 * "Debruine" still meets "De Bruyne". L2-normalised, so Qdrant's dot product is cosine.
 */
export function spellingVector(text) {
  const m = new Map();
  const add = (key, w) => {
    const k = fnv(key);
    m.set(k, (m.get(k) || 0) + w);
  };
  const s = sound(text), p = plain(text);
  for (const w of s.split(" ")) if (w) for (const g of grams(w, 3)) add("s:" + g, 1);
  for (const w of p.split(" ")) if (w) for (const g of grams(w, 3)) add("p:" + g, 0.5);
  const joined = s.replace(/ /g, "");
  if (joined && s.includes(" ")) for (const g of grams(joined, 3)) add("s:" + g, 0.5);
  let norm = 0;
  for (const v of m.values()) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  const indices = [...m.keys()].sort((a, b) => a - b);
  return { indices, values: indices.map((k) => m.get(k) / norm) };
}

/** Every name and alias becomes one point, tagged with its player id. */
export function namePoints(players) {
  const pts = [];
  let id = 1;
  for (const p of players) {
    const seen = new Set();
    for (const label of [p.name, ...(p.aliases || [])]) {
      const key = plain(label);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      pts.push({ id: id++, label, payload: { pid: p.id, name: p.name, label } });
    }
  }
  return pts;
}

/** Hits = [{score, payload:{pid,name,label}}], best first. One score per player, then decide. */
export function decide(hits) {
  const best = new Map();
  for (const h of hits) {
    const pid = h.payload.pid;
    if (!best.has(pid) || best.get(pid).score < h.score) best.set(pid, h);
  }
  const ranked = [...best.values()].sort((a, b) => b.score - a.score);
  const [a, b] = ranked;
  if (!a) return { verdict: "reject", score: 0 };
  const gap = a.score - (b ? b.score : 0);
  const out = { id: a.payload.pid, name: a.payload.name, matched: a.payload.label, score: round(a.score), runnerUp: b ? { id: b.payload.pid, name: b.payload.name, score: round(b.score) } : null };
  if (a.score >= ACCEPT && gap >= MARGIN) return { verdict: "accept", ...out };
  if (a.score >= SUGGEST) return { verdict: "suggest", ...out };
  return { verdict: "reject", ...out };
}

const round = (x) => Math.round(x * 1000) / 1000;

/* ---------- Qdrant calls ---------- */

async function qdrant(env, method, path, body) {
  const r = await fetch(env.QDRANT_URL.replace(/\/$/, "") + path, {
    method,
    headers: { "api-key": env.QDRANT_KEY, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!r.ok) throw new Error(`Qdrant ${method} ${path} -> ${r.status}: ${typeof data === "string" ? data : JSON.stringify(data.status || data)}`);
  return data;
}

async function searchSpelling(env, text, limit = 10) {
  const v = spellingVector(text);
  if (!v.indices.length) return [];
  const r = await qdrant(env, "POST", `/collections/${COLLECTION}/points/query`, { query: v, using: "chars", limit, with_payload: true });
  return r.result.points;
}

async function searchMeaning(env, text, limit = 10) {
  const r = await qdrant(env, "POST", `/collections/${COLLECTION}/points/query`, {
    query: { text: "query: " + text, model: env.DENSE_MODEL }, using: "meaning", limit, with_payload: true,
  });
  return r.result.points;
}

async function load(env) {
  const res = await fetch(env.DATA_URL, { cf: { cacheTtl: 0 } });
  if (!res.ok) throw new Error(`Could not read ${env.DATA_URL}: ${res.status}`);
  const players = (await res.json()).players;
  const pts = namePoints(players);
  const dense = !!env.DENSE_MODEL;
  try { await qdrant(env, "DELETE", `/collections/${COLLECTION}`); } catch {}
  await qdrant(env, "PUT", `/collections/${COLLECTION}`, {
    ...(dense ? { vectors: { meaning: { size: 384, distance: "Cosine" } } } : {}),
    sparse_vectors: { chars: {} },
  });
  for (let i = 0; i < pts.length; i += 100) {
    const batch = pts.slice(i, i + 100).map((p) => ({
      id: p.id,
      payload: p.payload,
      vector: { chars: spellingVector(p.label), ...(dense ? { meaning: { text: "passage: " + p.label, model: env.DENSE_MODEL } } : {}) },
    }));
    await qdrant(env, "PUT", `/collections/${COLLECTION}/points?wait=true`, { points: batch });
  }
  return { players: players.length, points: pts.length, dense };
}

/* ---------- HTTP ---------- */

function cors(env, req) {
  const origin = req.headers.get("origin") || "";
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return allowed.includes(origin)
    ? { "access-control-allow-origin": origin, "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type", vary: "origin" }
    : {};
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data, null, 2), { status, headers: { "content-type": "application/json", ...headers } });

function adminOk(env, url) {
  return env.ADMIN_TOKEN && url.searchParams.get("token") === env.ADMIN_TOKEN;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const h = cors(env, req);
    try {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });

      if (url.pathname === "/check" && req.method === "POST") {
        if (!h["access-control-allow-origin"]) return json({ error: "origin not allowed" }, 403);
        const { text } = await req.json();
        const t = String(text || "").slice(0, 60);
        if (!plain(t)) return json({ verdict: "reject", score: 0 }, 200, h);
        return json(decide(await searchSpelling(env, t)), 200, h);
      }

      if (url.pathname === "/health") {
        const r = await qdrant(env, "GET", `/collections/${COLLECTION}`);
        return json({ ok: true, points: r.result.points_count });
      }

      if (url.pathname === "/admin/load") {
        if (!adminOk(env, url)) return json({ error: "bad token" }, 401);
        return json({ ok: true, ...(await load(env)) });
      }

      if (url.pathname === "/admin/eval") {
        if (!adminOk(env, url)) return json({ error: "bad token" }, 401);
        const cases = await (await fetch(new URL("answer-tests.json", env.DATA_URL))).json().catch(() => null);
        if (!cases) return json({ error: "put the test set at data/answer-tests.json next to players.json" }, 404);
        const rows = [];
        for (const c of cases.cases) {
          const d = decide(await searchSpelling(env, c.typed));
          const row = { typed: c.typed, want: c.want || null, verdict: d.verdict, got: d.name || null, score: d.score };
          if (env.DENSE_MODEL) {
            const m = await searchMeaning(env, c.typed, 3);
            row.meaningTop = m.map((x) => `${x.payload.name} ${round(x.score)}`);
          }
          rows.push(row);
        }
        return json(summarise(cases.cases, rows));
      }

      return json({ error: "not found" }, 404, h);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502, h);
    }
  },

  async scheduled(_event, env) {
    await qdrant(env, "GET", `/collections/${COLLECTION}`);
  },
};

/** Score a test run: right = accepted or suggested as the intended player; wrongAccept = accepted as anyone else. */
export function summarise(cases, rows) {
  let pos = 0, right = 0, acceptedRight = 0, neg = 0, wrongAccept = 0, wrongSuggest = 0;
  rows.forEach((r, i) => {
    const c = cases[i];
    if (c.wantId) {
      pos++;
      if (r.gotId === undefined) r.gotId = null;
      const hit = r.got === c.want;
      if (hit && r.verdict !== "reject") right++;
      if (hit && r.verdict === "accept") acceptedRight++;
      if (!hit && r.verdict === "accept") wrongAccept++;
      r.ok = hit && r.verdict !== "reject";
    } else {
      neg++;
      if (r.verdict === "accept") wrongAccept++;
      if (r.verdict === "suggest") wrongSuggest++;
      r.ok = r.verdict !== "accept";
    }
  });
  return {
    meant: { total: pos, acceptedOrSuggested: right, acceptedOutright: acceptedRight },
    notInDatabase: { total: neg, suggested: wrongSuggest },
    wrongAccepts: wrongAccept,
    rows,
  };
}
