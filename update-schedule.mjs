#!/usr/bin/env node
// Keeps data/teams/<slug>.json in sync with ESPN's scoreboard.
//
// Regular season (ESPN seasontype=2, weeks 1-18):
//  1. Adds `result` ("Bears won 23-12", own score first) for finished games
//     that don't have one yet. Existing results are never overwritten; a
//     mismatch is only logged.
//  2. For every scheduled game in the next 14 days, corrects date,
//     kickoffLocal and network if ESPN shows something different and the
//     network is one we can map unambiguously.
//
// Postseason (ESPN seasontype=3, weeks 1-3 and 5; week 4 is the Pro Bowl):
//  3. Adds a game to a team's file as soon as ESPN names both teams in a
//     matchup. Eliminated teams get nothing.
//  4. Fills or corrects date, kickoffLocal and network whenever ESPN has a
//     real kickoff time (no 14-day window: playoff times are announced late).
//  5. Adds `result` when final, never overwriting an existing one.
//
// Edits are in-place on the single game line so the one-line-per-game format
// is preserved. Run generate-ics.mjs afterwards (the workflow does this).
//
// Options, for testing against saved ESPN data:
//   --only=regular|postseason   run one part
//   NFL_SEASON=2025             season year sent to ESPN (default 2026)
//   NFL_DATA_DIR=/path/data     data directory (default ./data)
//   ESPN_FIXTURE_DIR=/path      read <seasontype>-<week>.json from here
//                               instead of fetching

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const dir = dirname(fileURLToPath(import.meta.url));
const DATA = process.env.NFL_DATA_DIR ?? join(dir, "data");
const SEASON = Number(process.env.NFL_SEASON ?? 2026);
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);

const teams = JSON.parse(readFileSync(join(DATA, "teams.json"), "utf8")).teams;
const slugByFullName = Object.fromEntries(teams.map((t) => [t.fullName, t.slug]));
const nameBySlug = Object.fromEntries(teams.map((t) => [t.slug, t]));

const NETWORKS = { fox: "FOX", cbs: "CBS", nbc: "NBC", "nfl net": "NFL Network", "prime video": "Prime Video", netflix: "Netflix", espn: "ESPN", "espn,abc": "ESPN/ABC" };
const STREAMING_ONLY = new Set(["Prime Video", "Netflix"]);
const mapNetwork = (names) => {
  const key = names.map((n) => n.toLowerCase()).filter((n) => n !== "disney+" && n !== "espn deportes").join(",");
  return NETWORKS[key] ?? NETWORKS[key.split(",")[0]] ?? null;
};

// ESPN postseason week number -> round.
const ROUNDS = { 1: "Wild Card", 2: "Divisional", 3: "Conference Championship", 5: "Super Bowl" };

const fmtET = (iso) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour === "24" ? "00" : p.hour}:${p.minute}` };
};

async function getJson(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  throw new Error(`Failed to fetch ${url}`);
}

const scoreboard = (seasontype, week) =>
  process.env.ESPN_FIXTURE_DIR
    ? JSON.parse(readFileSync(join(process.env.ESPN_FIXTURE_DIR, `${seasontype}-${week}.json`), "utf8"))
    : getJson(`https://cdn.espn.com/core/nfl/scoreboard?xhr=1&week=${week}&seasontype=${seasontype}&year=${SEASON}`);

const files = {};
const load = (slug) => (files[slug] ??= readFileSync(join(DATA, "teams", `${slug}.json`), "utf8").split("\n"));
const changes = [];

const resultFor = (slug, me, opp) =>
  `${nameBySlug[slug].name} ${me.score > opp.score ? "won" : me.score < opp.score ? "lost" : "tied"} ${me.score}-${opp.score}`;

// Adds `result` to a line if it has none; logs a mismatch otherwise.
function applyResult(line, res, label) {
  const m = line.match(/"result": "([^"]*)"/);
  if (!m) {
    changes.push(`${label}: ${res}`);
    return line.replace(/ \}(,?)\s*$/, `, "result": "${res}" }$1`);
  }
  if (m[1] !== res) console.warn(`MISMATCH ${label}: file "${m[1]}" vs ESPN "${res}" (left alone)`);
  return line;
}

const getField = (line, k) => (line.match(new RegExp(`"${k}": (?:"([^"]*)"|null)`)) ?? [])[1] ?? null;
const setField = (line, k, v) => line.replace(new RegExp(`"${k}": (?:"[^"]*"|null)`), `"${k}": ${v === null ? "null" : JSON.stringify(v)}`);

// Brings date, kickoffLocal and network in line with ESPN. A streaming-only
// game keeps its service in `streaming`, so that counts as a match.
function applySchedule(line, et, network, label) {
  const cur = { date: getField(line, "date"), kickoffLocal: getField(line, "kickoffLocal"), network: getField(line, "network") };
  const want = { date: et.date, kickoffLocal: et.time, network };
  // Prime Video and Netflix games are stored as streaming, never network.
  // A game moving onto one (flexed from CBS, say) also drops its old network.
  if (STREAMING_ONLY.has(network)) {
    want.network = null;
    if (getField(line, "streaming") !== network) {
      changes.push(`${label}: network ${cur.network} -> null, streaming ${getField(line, "streaming")} -> ${network}`);
      line = setField(setField(line, "streaming", network), "network", null);
    }
  } else if (network && getField(line, "streaming") === network) want.network = null;
  const diffs = Object.keys(want).filter((k) => want[k] && want[k] !== cur[k]);
  for (const k of diffs) line = setField(line, k, want[k]);
  if (diffs.length && !getField(line, "timezone")) line = setField(line, "timezone", "America/New_York");
  if (diffs.length) changes.push(`${label}: ${diffs.map((k) => `${k} ${cur[k]} -> ${want[k]}`).join(", ")}`);
  return line;
}

const oneLine = (obj) => `    { ${Object.entries(obj).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(", ")} }`;

// Appends a game line as the last entry of the "games" array.
function appendGame(lines, obj) {
  const start = lines.findIndex((l) => /^\s*"games": \[/.test(l));
  let end = start + 1;
  while (end < lines.length && !/^\s*\],?\s*$/.test(lines[end])) end++;
  if (start < 0 || end >= lines.length) throw new Error("could not find the games array");
  const last = end - 1;
  if (last > start && !lines[last].trimEnd().endsWith(",")) lines[last] = lines[last].trimEnd() + ",";
  lines.splice(end, 0, oneLine(obj));
}

const today = new Date();
const horizon = new Date(today.getTime() + 14 * 864e5).toISOString().slice(0, 10);
const todayET = fmtET(today.toISOString()).date;

if (only !== "postseason") {
  for (let week = 1; week <= 18; week++) {
    const data = await scoreboard(2, week);
    for (const ev of data.content.sbData.events) {
      const comp = ev.competitions[0];
      const status = ev.status.type.name;
      const sides = comp.competitors.map((c) => ({ slug: slugByFullName[c.team.displayName], score: Number(c.score) }));
      if (sides.some((s) => !s.slug)) { console.warn(`Unmapped team in ${ev.shortName}`); continue; }
      const et = fmtET(ev.date);
      const network = mapNetwork((comp.broadcasts ?? []).flatMap((b) => b.names));

      for (const [i, me] of sides.entries()) {
        const opp = sides[1 - i];
        const lines = load(me.slug);
        const idx = lines.findIndex((l) => l.includes(`"seasonType": "regular", "week": ${week},`) && l.includes(`"opponent": "${nameBySlug[opp.slug].fullName}"`));
        if (idx < 0) continue;
        let line = lines[idx];

        if (status === "STATUS_FINAL") {
          line = applyResult(line, resultFor(me.slug, me, opp), `${me.slug} wk${week}`);
        } else if (status === "STATUS_SCHEDULED" && et.time !== "00:00" && et.date >= todayET && et.date <= horizon) {
          // Any game in the window, not only flexEligible ones: a primetime game
          // can be flexed OUT (Patriots-Chargers, Week 12), and those are marked
          // flexEligible: false. ESPN shows an unscheduled game at midnight ET,
          // which is a placeholder, not a kickoff.
          line = applySchedule(line, et, network, `${me.slug} wk${week} flex`);
        }
        lines[idx] = line;
      }
    }
  }
}

if (only !== "regular") {
  for (const week of Object.keys(ROUNDS).map(Number)) {
    const data = await scoreboard(3, week);
    for (const ev of data.content?.sbData?.events ?? []) {
      const comp = ev.competitions[0];
      const status = ev.status.type.name;
      const sides = comp.competitors.map((c) => ({ slug: slugByFullName[c.team?.displayName], homeAway: c.homeAway, score: Number(c.score) }));
      // Matchups not set yet show "TBD" teams; nothing to add until both are known.
      if (sides.some((s) => !s.slug)) continue;
      const et = fmtET(ev.date);
      const timeSet = et.time !== "00:00";
      const network = mapNetwork((comp.broadcasts ?? []).flatMap((b) => b.names));
      const headline = (comp.notes ?? []).map((n) => n.headline).find(Boolean) ?? `${ROUNDS[week]} Playoffs`;
      const special = comp.neutralSite && comp.venue?.fullName ? `${headline}, ${comp.venue.fullName}` : headline;

      for (const [i, me] of sides.entries()) {
        const opp = sides[1 - i];
        const oppName = nameBySlug[opp.slug].fullName;
        const label = `${me.slug} post wk${week}`;
        const lines = load(me.slug);
        const idx = lines.findIndex((l) => l.includes(`"seasonType": "postseason", "week": ${week},`));

        if (idx < 0) {
          appendGame(lines, {
            seasonType: "postseason",
            week,
            round: ROUNDS[week],
            date: timeSet ? et.date : null,
            kickoffLocal: timeSet ? et.time : null,
            timezone: timeSet ? "America/New_York" : null,
            opponent: oppName,
            homeAway: me.homeAway,
            network: network && !STREAMING_ONLY.has(network) ? network : null,
            streaming: network && STREAMING_ONLY.has(network) ? network : null,
            isPrimetimeOrSpecial: special,
            flexEligible: false,
            notes: comp.neutralSite ? "Neutral site; home/away is ESPN's designation." : null,
          });
          changes.push(`${label}: added ${ROUNDS[week]} ${me.homeAway === "home" ? "vs" : "@"} ${oppName}${timeSet ? ` ${et.date} ${et.time}` : " (time TBD)"}`);
          // Re-find so a game that is already final also gets its result.
        }
        const at = lines.findIndex((l) => l.includes(`"seasonType": "postseason", "week": ${week},`));
        let line = lines[at];
        if (!line.includes(`"opponent": "${oppName}"`)) {
          console.warn(`MISMATCH ${label}: file opponent differs from ESPN ${oppName} (left alone)`);
          continue;
        }
        // Schedule first, even for a final game: a game added while its time
        // was TBD may only be seen again once it is over.
        if (timeSet) line = applySchedule(line, et, network, `${label} schedule`);
        if (status === "STATUS_FINAL") line = applyResult(line, resultFor(me.slug, me, opp), label);
        lines[at] = line;
      }
    }
  }
}

for (const [slug, lines] of Object.entries(files)) {
  const text = lines.join("\n");
  const orig = readFileSync(join(DATA, "teams", `${slug}.json`), "utf8");
  if (text === orig) continue;
  JSON.parse(text); // refuse to write invalid JSON
  const touched = changes.some((c) => c.startsWith(slug + " "));
  if (touched) writeFileSync(join(DATA, "teams", `${slug}.json`), text);
}
console.log(changes.length ? changes.join("\n") : "No schedule changes.");
