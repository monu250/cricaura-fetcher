// Fetches current cricket matches from CricketData.org and writes them to
// the "international" collection in Firestore. Runs on GitHub Actions.
// Secrets (CRICAPI_KEY, FETCHER_EMAIL, FETCHER_PASSWORD, FIREBASE_WEB_API_KEY) come from the environment.
import { fileURLToPath } from "node:url";

const PROJECT_ID = "cricaura-bf4d4";
// Firebase web API key comes from the repository secrets.
const WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY;
const CRICAPI_URL = "https://api.cricapi.com/v1/currentMatches";

const clean = (s, max = 120) => String(s ?? "").trim().slice(0, max);
const norm = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();

// Which team does each score line belong to? The "inning" text is not always clean.
function assignScores(teamA, teamB, scores) {
  const names = { A: norm(teamA), B: norm(teamB) };
  const lists = { A: [], B: [] };
  let lastTeam = null;
  let lastEntry = null;

  for (const s of scores || []) {
    const label = norm(String(s.inning || "").replace(/\s*inning\s*\d*\s*$/i, ""));
    const tokens = label.split(",").map((t) => t.trim()).filter(Boolean);
    let team = null;

    if (tokens.length >= 2) {
      // Label names both teams: give the line to the team that has no score yet.
      if (lists.A.length === 0 && lists.B.length > 0) team = "A";
      else if (lists.B.length === 0 && lists.A.length > 0) team = "B";
      else if (tokens[0] === names.A) team = "A";
      else if (tokens[0] === names.B) team = "B";
    } else {
      const t = tokens[0] || "";
      if (t === names.A) team = "A";
      else if (t === names.B) team = "B";
      else {
        const inA = names.A && t.includes(names.A);
        const inB = names.B && t.includes(names.B);
        if (inA && inB) team = names.A.length >= names.B.length ? "A" : "B";
        else if (inA) team = "A";
        else if (inB) team = "B";
      }
    }
    if (!team) team = lastTeam === "A" ? "B" : lastTeam === "B" ? "A" : "A";

    const entry = { r: Number(s.r) || 0, w: Number(s.w) || 0, o: s.o ?? 0 };
    lists[team].push(entry);
    lastTeam = team;
    lastEntry = entry;
  }
  return { lists, lastTeam, lastEntry };
}

const scoreText = (list) => (list.length ? list.map((e) => e.r + "/" + e.w).join(" & ") : "-");

const TOTAL_OVERS = { t20: 20, odi: 50, t10: 10 };

// Turns one match from the API into the fields our app reads.
export function mapMatch(raw) {
  if (!raw || !raw.id || !Array.isArray(raw.teams) || raw.teams.length < 2) return null;
  const teamA = clean(raw.teams[0], 60);
  const teamB = clean(raw.teams[1], 60);
  if (!teamA || !teamB) return null;

  const parts = clean(raw.name, 300).split(", ");
  const series = parts.length > 1 ? parts[parts.length - 1] : clean(raw.name, 100);

  const started = !!raw.matchStarted;
  const ended = !!raw.matchEnded;
  const status = !started ? "upcoming" : ended ? "final" : "live";

  const { lists, lastTeam, lastEntry } = assignScores(teamA, teamB, raw.score);

  let startTime = Date.parse(String(raw.dateTimeGMT || "") + (String(raw.dateTimeGMT || "").endsWith("Z") ? "" : "Z"));
  if (Number.isNaN(startTime)) startTime = Date.parse(raw.date || "");
  if (Number.isNaN(startTime)) startTime = 0;

  const info = Array.isArray(raw.teamInfo) ? raw.teamInfo : [];
  const logoOf = (name) => {
    const hit = info.find((t) => norm(t.name) === norm(name));
    return hit && hit.img ? clean(hit.img, 300) : null;
  };

  const type = clean(raw.matchType, 10).toLowerCase();
  const scoreLines = Array.isArray(raw.score) ? raw.score.length : 0;
  const statusText = clean(raw.status, 160);

  return {
    id: String(raw.id),
    fields: {
      source: "cricketdata",
      apiId: String(raw.id),
      teamA,
      teamB,
      tournamentName: clean(series, 100),
      matchType: type.toUpperCase(),
      status,
      scoreA: scoreText(lists.A),
      scoreB: scoreText(lists.B),
      overs: lastEntry ? lastEntry.o + " ov" : "-",
      summary: statusText,
      venue: clean(raw.venue, 120),
      startTime,
      totalOvers: TOTAL_OVERS[type] || 0,
      innings: Math.min(2, Math.max(1, scoreLines)),
      battingTeam: lastTeam || "A",
      result: status === "final" ? statusText : null,
      logoA: logoOf(teamA),
      logoB: logoOf(teamB),
      updatedAt: Date.now()
    }
  };
}

// ---- Firestore REST value encoding ----
function toValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  return { stringValue: String(v) };
}
export function toFields(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k] = toValue(v);
  return out;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function main() {
  const key = process.env.CRICAPI_KEY;
  const email = process.env.FETCHER_EMAIL;
  const password = process.env.FETCHER_PASSWORD;
  if (!key || !email || !password || !WEB_API_KEY) {
    fail("Missing secrets. Check CRICAPI_KEY, FETCHER_EMAIL, FETCHER_PASSWORD and FIREBASE_WEB_API_KEY in the repository secrets.");
  }

  // 1) Get matches from the cricket API (one request = one hit)
  const apiRes = await fetch(CRICAPI_URL + "?apikey=" + encodeURIComponent(key) + "&offset=0");
  if (!apiRes.ok) fail("CricketData request failed: HTTP " + apiRes.status);
  const body = await apiRes.json();
  if (body.status !== "success") {
    const reason = clean(body.reason || body.status, 200);
    // Out of hits for today: not an error, just skip until tomorrow (or a bigger plan)
    if (/hit|limit|quota/i.test(reason)) {
      console.log("CricketData hit limit reached, skipping this run: " + reason);
      return;
    }
    fail("CricketData error: " + reason);
  }

  const info = body.info || {};
  console.log("CricketData hits: used " + (info.hitsUsed ?? "?") + ", today " + (info.hitsToday ?? "?") +
    ", limit " + (info.hitsLimit ?? "?") + ", total matches " + (info.totalRows ?? "?"));

  const seen = new Set();
  const docs = [];
  for (const raw of Array.isArray(body.data) ? body.data : []) {
    const d = mapMatch(raw);
    if (d && !seen.has(d.id)) { seen.add(d.id); docs.push(d); }
  }
  if (docs.length === 0) {
    console.log("No matches to write.");
    return;
  }

  // 2) Sign in as the fetcher user
  const authRes = await fetch(
    "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + encodeURIComponent(WEB_API_KEY),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, returnSecureToken: true })
    }
  );
  const authBody = await authRes.json();
  if (!authRes.ok) fail("Firebase sign-in failed: " + clean(authBody && authBody.error && authBody.error.message, 80));

  // 3) Write all matches in one request
  const base = "projects/" + PROJECT_ID + "/databases/(default)/documents";
  const writes = docs.map((d) => ({
    update: { name: base + "/international/" + d.id, fields: toFields(d.fields) }
  }));
  const commitRes = await fetch("https://firestore.googleapis.com/v1/" + base + ":commit", {
    method: "POST",
    headers: { Authorization: "Bearer " + authBody.idToken, "Content-Type": "application/json" },
    body: JSON.stringify({ writes })
  });
  if (!commitRes.ok) {
    const text = await commitRes.text();
    fail("Firestore write failed (HTTP " + commitRes.status + "): " + clean(text, 300) +
      "\nCheck: users/<fetcher uid> has role = fetcher, and the Firestore rules for /international are published.");
  }
  console.log("Wrote " + writes.length + " matches to Firestore.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => fail("Unexpected error: " + clean(e && e.message, 200)));
}
