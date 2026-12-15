// Offline check of the smart answer matching: node worker/test/eval.mjs
// Uses the same vectors and decision as the Worker, with an exact in-memory
// stand-in for Qdrant's sparse dot-product search, and the game's own typo check first.
import { readFileSync } from "node:fs";
import { spellingVector, namePoints, decide, summarise } from "../worker.js";

const root = new URL("../../", import.meta.url);
const players = JSON.parse(readFileSync(new URL("data/players.json", root))).players;
const { cases } = JSON.parse(readFileSync(new URL("data/answer-tests.json", root)));

// The game's existing matcher (copied from index.html: norm, lev, matchIdx)
const norm = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const lev = (a, b) => { const m = a.length, n = b.length; let d = Array.from({ length: n + 1 }, (_, j) => j); for (let i = 1; i <= m; i++) { let prev = d[0]; d[0] = i; for (let j = 1; j <= n; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; } } return d[n]; };
const groups = players.map((p) => [p.name, ...p.aliases]);
function matchIdx(v) {
  const n = norm(v); if (!n) return -2;
  const i = groups.findIndex((al) => al.some((a) => norm(a) === n)); if (i >= 0) return i;
  const tol = n.length >= 8 ? 2 : n.length >= 5 ? 1 : 0; if (!tol) return -1;
  let best = -1, bd = 99, tie = false;
  groups.forEach((al, k) => { const d = Math.min(...al.map((a) => lev(n, norm(a)))); if (d < bd) { bd = d; best = k; tie = false; } else if (d === bd && k !== best) tie = true; });
  return bd <= tol && !tie ? best : -1;
}

const pts = namePoints(players).map((p) => ({ ...p, vec: spellingVector(p.label) }));
const dot = (a, b) => { const m = new Map(a.indices.map((k, i) => [k, a.values[i]])); let s = 0; b.indices.forEach((k, i) => { if (m.has(k)) s += m.get(k) * b.values[i]; }); return s; };
const search = (text) => { const q = spellingVector(text); return pts.map((p) => ({ score: dot(q, p.vec), payload: p.payload })).filter((h) => h.score > 0).sort((a, b) => b.score - a.score).slice(0, 10); };

const rows = [], today = [];
for (const c of cases) {
  const k = matchIdx(c.typed);
  const local = k >= 0 ? players[k].name : null;
  today.push(local);
  // The Worker is only asked when the game's own check finds nothing
  const d = local ? { verdict: "accept", name: local, score: 1, via: "game" } : { ...decide(search(c.typed)), via: "qdrant" };
  rows.push({ typed: c.typed, want: c.want || null, verdict: d.verdict, got: d.name || null, score: d.score, via: d.via, runnerUp: d.runnerUp ? `${d.runnerUp.name} ${d.runnerUp.score}` : "" });
}
const s = summarise(cases, rows);
const todayRight = cases.filter((c, i) => c.wantId && today[i] === c.want).length;
const todayWrong = cases.filter((c, i) => today[i] && today[i] !== c.want).length;

for (const r of s.rows) console.log(`${r.ok ? "ok  " : "MISS"} ${r.typed.padEnd(15)} ${r.verdict.padEnd(8)} ${String(r.got).padEnd(26)} ${String(r.score).padEnd(6)} ${r.via.padEnd(7)} ${r.want ? "want " + r.want : ""} ${r.runnerUp ? "| 2nd " + r.runnerUp : ""}`);
console.log(`\nToday's typo check alone: ${todayRight}/${s.meant.total} meant answers accepted, ${todayWrong} wrong accepts`);
console.log(`With the smart check:     ${s.meant.acceptedOrSuggested}/${s.meant.total} accepted or suggested (${s.meant.acceptedOutright} outright), ${s.wrongAccepts} wrong accepts, ${s.notInDatabase.suggested}/${s.notInDatabase.total} not-in-database answers got a "did you mean"`);
