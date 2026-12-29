# NFL Schedule Calendars

Subscribable calendars for all 32 NFL teams, one shared landing page with
search, published at [nfl.stevescher.com](https://nfl.stevescher.com).

Started as a 3-team prototype (Bills, Giants, Jets) to validate the
data/page pattern, then scaled to the full league once that pattern proved
out. See "Adding a team" below for how a new team (or a correction to an
existing one) gets added.

## How it works

- `data/teams.json` is the shared team index: slug, city, name,
  abbreviation, search aliases, brand colors, and stadium for every
  supported team. The homepage search and per-team page branding both read
  from this file.
- `data/teams/<slug>.json` holds one team's full schedule (`seasonType`,
  games array, `result` for completed games, `postseason` placeholder).
- `generate-ics.mjs` loops over every file in `data/teams/`, and for each
  team writes:
  - `docs/<slug>.ics`, that team's subscribable calendar feed
  - `docs/data/teams/<slug>.json`, a published copy for the page to fetch
  - It also publishes `docs/data/teams.json` (the shared index).
- `docs/assets/team.css` and `docs/assets/team.js` are the shared page
  logic, used by every team page. Colors come from `data/teams.json` and
  are applied as CSS custom properties at runtime, no per-team CSS files.
- `docs/assets/fonts.css` and `docs/assets/fonts/` serve Archivo and Archivo
  Black from this site. Don't link Google Fonts from any page: it would send
  each visitor's IP address to Google, which the privacy policy doesn't
  disclose.
- `docs/<slug>/index.html` is a small per-team shell (same markup for every
  team) that loads the shared assets and calls `initTeamPage('<slug>')`.
  This gives clean URLs (`nfl.stevescher.com/bills`) on GitHub Pages, which
  has no server-side routing.
- `docs/index.html` is the homepage: team grid plus a typeahead search box
  that matches against `data/teams.json` aliases.

## Adding or correcting a team

1. Add or edit its entry in `data/teams.json` (slug, city, name,
   abbreviation, aliases, colors, stadium).
2. Add or edit `data/teams/<slug>.json` with that team's schedule.
3. Run `node generate-ics.mjs`: this regenerates that team's `.ics`,
   published data copy, and (for a new team) its `docs/<slug>/index.html`
   page shell automatically from the canonical template
   (`docs/bills/index.html`). No manual page-shell copying needed.
4. Commit everything, including the regenerated `docs/` output.

## Accent color contrast

Several teams' secondary/accent color (light gold, silver) fails contrast
as a solid button background with white text. `docs/assets/team.js`
computes each team's accent contrast at runtime (WCAG relative luminance)
and switches to dark button text automatically when needed, so no
per-team override is required in the data.

## Standings

`fetch-standings.mjs` pulls current record + division rank for all 32
teams from ESPN's public standings API in one request
(`site.api.espn.com/apis/v2/sports/football/nfl/standings?seasontype=2&level=3`)
and writes `data/standings.json`. No tiebreaker logic of our own; it's a
straight read of ESPN's already-computed standings, matched to our team
slugs by abbreviation (with a small alias map for the couple of cases
where ESPN's abbreviation differs from ours, e.g. Washington).

`generate-ics.mjs` publishes `data/standings.json` to `docs/data/` if it
exists; each team page fetches it and shows a record badge (e.g. "7-3,
2nd in AFC East") next to the team name. The file is optional: if it's
missing (never fetched, or the fetch failed), the badge simply doesn't
render, no broken page.

Standings are refreshed automatically (see "Automation" below); you don't
need to run `fetch-standings.mjs` by hand.

## Automation

Everything below runs unattended in one GitHub Actions workflow,
`.github/workflows/update-standings.yml`, every 15 minutes all year
(`*/15 * * * *`). It can also be started manually from the Actions tab
(`workflow_dispatch`).

Each run:

1. `node fetch-standings.mjs` updates `data/standings.json` (records,
   division rank, streak) from ESPN.
2. `node update-schedule.mjs` reads ESPN's scoreboard for weeks 1-18
   (`cdn.espn.com/core/nfl/scoreboard?xhr=1&week=N&seasontype=2&year=2026`)
   and edits `data/teams/<slug>.json` in place (one line per game is
   preserved):
   - **Scores:** adds `result` (e.g. `"Bears lost 7-31"`, own score first)
     to finished games that don't have one. An existing `result` is never
     overwritten; a disagreement is only logged as a `MISMATCH` warning.
   - **Flex changes:** for every scheduled game in the next 14 days (not
     only `flexEligible` ones, since primetime games can be flexed out),
     corrects `date`, `kickoffLocal` and `network` when ESPN differs. Only
     networks it can map unambiguously (FOX, CBS, NBC, ESPN, ESPN/ABC,
     Prime Video, Netflix, NFL Network) are applied, and ESPN's midnight-ET
     "time not set" placeholder is ignored. This also fills the Week 17/18
     `null` placeholders once ESPN has a real kickoff inside the window. It
     does not touch `isPrimetimeOrSpecial`.
   - **Postseason:** reads ESPN's playoff scoreboard (`seasontype=3`, weeks
     1-3 and 5; week 4 is the Pro Bowl and is skipped). As soon as ESPN
     names both teams in a matchup, it adds the game to both teams' files
     (see "Postseason games" below), then fills the kickoff time and network
     whenever ESPN has a real time (no 14-day window) and adds `result`
     when final. Eliminated teams get nothing.
3. If any team file changed, `node generate-ics.mjs` regenerates the `.ics`
   feeds and the published data under `docs/`. It is skipped otherwise,
   since it bumps DTSTAMP on every feed.
4. If anything changed, the workflow commits and pushes to `main`, and
   GitHub Pages redeploys nfl.stevescher.com (usually 1-2 minutes). If
   nothing changed there is no commit.
5. `node validate.mjs` checks the data (see "Validation" below). It runs
   after the commit, so good updates still ship; a problem fails the run.

GitHub does not honor the 15-minute schedule: in practice the workflow runs
about three times a day (measured December 2026), so a score can take
several hours to appear after ESPN marks the game final, plus the Pages
deploy. Calendar apps re-fetch subscribed `.ics`
feeds on their own schedule (often hours), which we don't control.

A failed run emails the repo owner via GitHub's normal Actions notifications.

### Validation

`validate.mjs` exits non-zero if it finds a problem. Run it locally after
any hand edit:

```bash
node validate.mjs            # file checks + ESPN cross-check
node validate.mjs --offline  # file checks only, no network
```

- **File checks:** each team has weeks 1-18 with one bye, playoff games
  have a valid round, and every game (regular season and playoffs) agrees
  with the opponent's file (date, kickoff, timezone, network,
  opposite home/away, mirrored score).
- **ESPN cross-check:** every game against ESPN's regular-season and
  playoff scoreboards, including playoff matchups missing from a file:
  opponent, home/away, date, kickoff, network, final score,
  and any game still without a score 18 hours after kickoff. Unannounced
  slots (null date) are skipped. Before kickoff, `ESPN/ABC` is accepted
  when ESPN lists only `ESPN`, because the ABC simulcast is often listed
  late.

It was added after a 2026-12-08 audit found 47 home/away errors, wrong
kickoff times and a missed flex in the hand-compiled data; the file checks
alone catch about half of those (pairs where both files said "home" or both
said "away"), the ESPN check catches all of them.

### Not automated

- **Week 17/18 `null` placeholders** are filled only once they fall inside
  the 14-day window; before that they stay TBD unless edited by hand.
- **Source:** ESPN only. If ESPN is wrong, the calendars will be wrong too.
- **Schedule structure** (new opponents, home/away, bye weeks) is never
  changed automatically; edit the data file and run `node generate-ics.mjs`.

### Postseason games

Playoff games are added to each team's `games` list in the same one-line
format, with `seasonType: "postseason"`, ESPN's playoff week number (1 Wild
Card, 2 Divisional, 3 Conference Championship, 5 Super Bowl) and a `round`
field. The calendar title shows the round (`Bills @ Broncos (Divisional)`)
and the page shows WC, DIV, CONF or SB in the week column. The Super Bowl is
a neutral-site game; its `homeAway` is ESPN's designation and the venue goes
in `isPrimetimeOrSpecial`. The `postseason` placeholder object is left as
is; the page only shows its note when a team has no playoff games.

To test without live data, both `update-schedule.mjs` and `validate.mjs`
accept `NFL_SEASON`, `NFL_DATA_DIR` and `ESPN_FIXTURE_DIR` (saved ESPN
responses named `<seasontype>-<week>.json`), and `update-schedule.mjs`
accepts `--only=regular` or `--only=postseason`. The postseason code was
tested by replaying ESPN's 2025 playoffs (bracket set with some times TBD,
then every round through the Super Bowl) against a copy of the data.

### History

This used to be a weekly Claude Code scheduled task that researched and
reported changes for a human to apply, then a daily Claude task that
pushed directly. Both were replaced by the workflow above and the scheduled
task has been disabled.

## Duration convention

Games with no confirmed end time use a 3.5-hour default duration.
