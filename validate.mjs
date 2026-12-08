#!/usr/bin/env node
// Checks data/teams/*.json for errors and exits non-zero if it finds any, so
// the scheduled workflow fails and GitHub emails the repo owner.
//
// Two kinds of check:
//  1. Internal (no network): every team has weeks 1-18 with exactly one bye,
//     and every regular-season game agrees with the opponent's file (same
//     date, kickoff and network, opposite home/away, mirrored score). Of the
//     47 home/away errors found on 2026-12-08, this check alone catches 25
//     pairs where both files said "home" or both said "away"; the others had
//     both files flipped consistently and only the ESPN check catches them.
//  2. ESPN cross-check: every regular-season game against ESPN's scoreboard
//     (opponent, home/away, date, kickoff, network, final score), plus any
//     finished game that still has no score.
//
// Usage:
//   node validate.mjs            both checks
//   node validate.mjs --offline  internal checks only (no network)

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const dir = dirname(fileURLToPath(import.meta.url));
const SEASON = 2026;
const offline = process.argv.includes("--offline");
// A game with no score this long after kickoff is reported. Generous because
// GitHub runs the "every 15 minutes" workflow only a few times a day.
const STALE_RESULT_HOURS = 18;

const teams = JSON.parse(readFileSync(join(dir, "data", "teams.json"), "utf8")).teams;
const bySlug = Object.fromEntries(teams.map((t) => [t.slug, t]));
const byFullName = Object.fromEntries(teams.map((t) => [t.fullName, t]));
const errors = [];
const err = (msg) => errors.push(msg);

// ---------- load ----------
const files = {};
for (const f of readdirSync(join(dir, "data", "teams")).filter((f) => f.endsWith(".json"))) {
  const slug = f.replace(/\.json$/, "");
  if (!bySlug[slug]) { err(`${f}: no entry in data/teams.json`); continue; }
  try {
    files[slug] = JSON.parse(readFileSync(join(dir, "data", "teams", f), "utf8"));
  } catch (e) {
    err(`${f}: invalid JSON (${e.message})`);
  }
}
for (const t of teams) if (!files[t.slug]) err(`${t.slug}: missing data/teams/${t.slug}.json`);

const isBye = (g) => g.opponent === "BYE WEEK";
const regular = (slug) => (files[slug]?.games ?? []).filter((g) => g.seasonType === "regular");
const game = (slug, week) => regular(slug).find((g) => g.week === week);

// ---------- 1. internal checks ----------
for (const slug of Object.keys(files)) {
  const reg = regular(slug);
  for (let w = 1; w <= 18; w++) {
    const n = reg.filter((g) => g.week === w).length;
    if (n !== 1) err(`${slug} wk${w}: ${n} regular-season entries (expected 1)`);
  }
  const byes = reg.filter(isBye).length;
  if (byes !== 1) err(`${slug}: ${byes} bye weeks (expected 1)`);

  for (const g of reg.filter((g) => !isBye(g))) {
    const tag = `${slug} wk${g.week}`;
    const opp = byFullName[g.opponent];
    if (!opp) { err(`${tag}: unknown opponent "${g.opponent}"`); continue; }
    if (!["home", "away"].includes(g.homeAway)) err(`${tag}: homeAway is ${JSON.stringify(g.homeAway)}`);
    if (g.date && !/^\d{4}-\d{2}-\d{2}$/.test(g.date)) err(`${tag}: bad date ${g.date}`);
    if (g.kickoffLocal && !/^\d{2}:\d{2}$/.test(g.kickoffLocal)) err(`${tag}: bad kickoffLocal ${g.kickoffLocal}`);
    if (g.date && (!g.kickoffLocal || !g.timezone)) err(`${tag}: has a date but no kickoffLocal/timezone`);

    const o = game(opp.slug, g.week);
    const me = bySlug[slug];
    if (!o || o.opponent !== me.fullName) {
      err(`${tag}: plays ${opp.slug}, but ${opp.slug} wk${g.week} is ${o ? `vs "${o.opponent}"` : "missing"}`);
      continue;
    }
    // A confirmed pair is compared once, from the alphabetically first slug.
    if (slug > opp.slug) continue;
    if (g.homeAway === o.homeAway) err(`${tag} vs ${opp.slug}: both files say "${g.homeAway}"`);
    for (const k of ["date", "kickoffLocal", "timezone", "network"]) {
      if (g[k] !== o[k]) err(`${tag} vs ${opp.slug}: ${k} ${JSON.stringify(g[k])} vs ${JSON.stringify(o[k])}`);
    }
    const score = (r) => r?.match(/(won|lost|tied) (\d+)-(\d+)$/);
    const a = score(g.result), b = score(o.result);
    if (!!g.result !== !!o.result) err(`${tag} vs ${opp.slug}: result only in one file`);
    else if (a && b && (a[2] !== b[3] || a[3] !== b[2])) err(`${tag} vs ${opp.slug}: scores "${g.result}" vs "${o.result}"`);
    if (g.result && !a) err(`${tag}: unparseable result "${g.result}"`);
  }
}

// ---------- 2. ESPN cross-check ----------
const NETWORKS = { fox: "FOX", cbs: "CBS", nbc: "NBC", "nfl net": "NFL Network", "prime video": "Prime Video", netflix: "Netflix", espn: "ESPN", abc: "ABC" };
// ESPN lists a simulcast as separate names; the data files say "ESPN/ABC".
const espnNetworks = (names) => {
  const nets = new Set(names.map((n) => NETWORKS[n.toLowerCase()]).filter(Boolean));
  if (nets.has("ESPN") && nets.has("ABC")) { nets.delete("ESPN"); nets.delete("ABC"); nets.add("ESPN/ABC"); }
  return [...nets];
};

const fmtLocal = (iso, tz) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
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

if (!offline) {
  const now = Date.now();
  for (let week = 1; week <= 18; week++) {
    const data = await getJson(`https://cdn.espn.com/core/nfl/scoreboard?xhr=1&week=${week}&seasontype=2&year=${SEASON}`);
    const seen = new Set();
    for (const ev of data.content.sbData.events) {
      const comp = ev.competitions[0];
      const sides = comp.competitors.map((c) => ({ t: byFullName[c.team.displayName], homeAway: c.homeAway, score: Number(c.score) }));
      if (sides.some((s) => !s.t)) { err(`ESPN wk${week}: unmapped team in ${ev.shortName}`); continue; }
      const final = ev.status.type.name === "STATUS_FINAL";
      // ESPN shows a game whose time is not set yet at midnight ET.
      const timeSet = fmtLocal(ev.date, "America/New_York").time !== "00:00";
      const espnNets = espnNetworks((comp.broadcasts ?? []).flatMap((b) => b.names));

      for (const [i, me] of sides.entries()) {
        const them = sides[1 - i];
        seen.add(me.t.slug);
        const tag = `${me.t.slug} wk${week}`;
        const g = game(me.t.slug, week);
        if (!g) continue; // reported by the internal check
        if (g.opponent !== them.t.fullName) { err(`${tag}: opponent "${g.opponent}", ESPN has ${them.t.fullName}`); continue; }
        if (g.homeAway !== me.homeAway) err(`${tag}: homeAway "${g.homeAway}", ESPN has "${me.homeAway}" (${comp.venue?.fullName ?? "venue unknown"})`);

        // A null date/time is an unannounced slot, not an error; it gets filled by hand.
        if (timeSet && g.date) {
          const local = fmtLocal(ev.date, g.timezone);
          if (g.date !== local.date) err(`${tag}: date ${g.date}, ESPN has ${local.date}`);
          if (g.kickoffLocal !== local.time) err(`${tag}: kickoff ${g.kickoffLocal}, ESPN has ${local.time} (${g.timezone})`);
        }
        // Only compare networks we can map, and accept a match in either field.
        // ESPN often lists an ABC simulcast only close to kickoff, so before a
        // game "ESPN/ABC" in the file is accepted when ESPN shows just "ESPN".
        const lateAbc = !final && g.network === "ESPN/ABC" && espnNets.includes("ESPN");
        if (espnNets.length && (g.network || g.streaming) && !lateAbc && !espnNets.some((n) => n === g.network || n === g.streaming)) {
          err(`${tag}: network ${JSON.stringify(g.network)}/streaming ${JSON.stringify(g.streaming)}, ESPN has ${espnNets.join(", ")}`);
        }

        if (final) {
          const want = `${me.t.name} ${me.score > them.score ? "won" : me.score < them.score ? "lost" : "tied"} ${me.score}-${them.score}`;
          if (!g.result) err(`${tag}: no result, ESPN final is "${want}"`);
          else if (g.result !== want) err(`${tag}: result "${g.result}", ESPN has "${want}"`);
        } else if (g.result) {
          err(`${tag}: has result "${g.result}" but ESPN status is ${ev.status.type.name}`);
        } else if (now - new Date(ev.date).getTime() > STALE_RESULT_HOURS * 3600e3) {
          err(`${tag}: kicked off over ${STALE_RESULT_HOURS}h ago, no result and ESPN not final (${ev.status.type.name})`);
        }
      }
    }
    for (const slug of Object.keys(files)) {
      const g = game(slug, week);
      if (g && !isBye(g) && !seen.has(slug)) err(`${slug} wk${week}: game vs ${g.opponent} not on ESPN's week ${week} scoreboard`);
      if (g && isBye(g) && seen.has(slug)) err(`${slug} wk${week}: bye in file, but ESPN has a game`);
    }
  }
}

if (errors.length) {
  console.error(`validate: ${errors.length} problem(s)\n` + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}
console.log(`validate: OK (${Object.keys(files).length} teams, ${offline ? "internal checks only" : "internal + ESPN"})`);
