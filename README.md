# French Tender Scraper (NestJS)

Scrapes appels d'offres from five French public-procurement platforms and the
Partenaire GC subscriber area:

| Site key        | Platform                                                        | Login needed |
|-----------------|-----------------------------------------------------------------|--------------|
| `maximilien`    | Maximilien — Île-de-France (marches.maximilien.fr)              | Yes (free, SIRET-based account) |
| `aw-solutions`  | AW Solutions (marches-publics.info)                             | Yes (enterprise account) |
| `achatpublic`   | achatpublic.com — salle des marchés                             | Yes (Identifiant + password) |
| `emarchespublics` | e-marchespublics.com                                            | No for the public "derniers AO" list |
| `bpifrance`     | Bpifrance appels d'offres (bpifrance.fr/appels-offres)          | No |
| `partenaire-gc` | Partenaire GC — espace abonné (partenaire-gc.com/espace-abonne) | Yes (paid subscription, [manual login](#partenaire-gc-manual-login)) |

> ⚠️ **Legal note** — These are private platforms whose Terms of Service
> generally restrict automated access, including with your own account
> (achatpublic.com additionally ties access to client certificates).
> Run this only after reviewing each platform's CGU, keep the built-in rate
> limits, and prefer official open data when it covers your need: BOAMP
> (boamp.fr / API), the DECP dataset on data.gouv.fr, or PLACE
> (marches-publics.gouv.fr) for State tenders — most tenders on the
> platforms above are republications of those public sources.
> Partenaire GC's *mentions légales* forbid reproducing or copying any part of
> the site without its prior authorisation, except for private personal use:
> storing its offers for business use needs their agreement — and the Claude
> analysis below sends each new offer's description to Anthropic's API.

## Architecture

```
src/
├── main.ts / app.module.ts
├── cli/login-session.ts  # manual login for sites whose login form is not automated
├── tenders/            # SQLite storage (better-sqlite3), REST search API
├── analysis/           # Claude analysis of offer details (classification + extraction), OpenAI fallback
├── documents/          # offer documents: links, download with the session, PDF/Word text, email attachments
├── alerts/             # emails to the operator (expired session, Claude credit problem)
└── scrapers/
    ├── browser.service.ts     # Playwright browser + per-site persistent sessions
    ├── base.scraper.ts        # login-once, delays/retries, debug dumps, extraction
    ├── <site>.scraper.ts      # one module per platform
    ├── scraping.service.ts    # orchestration + results
    ├── scraper.scheduler.ts   # periodic runs
    └── scrape.controller.ts   # on-demand runs
```

Each site scraper extends `BaseScraper` and implements two things:
1. `login(page)` — the site's login flow (runs once, session is then saved to disk).
2. `scrape(filters)` — navigate to the listing, apply keywords, extract.

Extraction is selector-driven and configurable via env vars, because these
platforms revamp their HTML regularly.

## Setup

```bash
cp .env.example .env          # fill in your credentials
npm install                   # installs deps + Playwright Chromium
npm run start:dev
npm test                      # builds, then runs the unit tests (node:test, no extra dependency)
```

With pnpm (≥ 10), dependency build scripts only run for packages listed in
`pnpm.onlyBuiltDependencies` in `package.json`. `better-sqlite3` is listed there
because it needs its native addon; without it the app crashes at startup with
"Could not locate the bindings file". If you installed before that entry existed,
run `pnpm rebuild better-sqlite3`.

Production runs on the VPS in Docker (Chromium included, scheduled runs, no
published port): see [docs/deployment-vps.md](docs/deployment-vps.md).

## Usage

First run a single scraper (Bpifrance needs no login — good smoke test):

```bash
curl -X POST localhost:3000/api/scrape/run \
  -H 'Content-Type: application/json' \
  -d '{"sites": ["bpifrance"]}'
```

Then the ones needing credentials (the first run performs the login and saves
the session to `./sessions/`, so you authenticate only once per site):

```bash
curl -X POST localhost:3000/api/scrape/run \
  -H 'Content-Type: application/json' \
  -d '{"sites": ["maximilien", "aw-solutions", "achatpublic"], "keywords": ["informatique"]}'
```

Query results:

```bash
curl 'localhost:3000/api/tenders?site=maximilien&q=informatique&since=2026-11-01'
curl  localhost:3000/api/tenders/stats
curl  localhost:3000/api/scrape/last-runs
```

Swagger UI: http://localhost:3000/api/docs

Scheduling: set `SCRAPE_CRON` in `.env`, a cron expression in Paris time
(e.g. `0 8,12,16,20 * * *` for 4 runs a day; empty disables). Between platforms the orchestrator waits 5 s, and each
interaction has a randomized delay (`SCRAPE_MIN_DELAY_MS`).

Only one run happens at a time: a run requested (API or schedule) while another
is in progress is refused — the API answers `409 Conflict`.

## Partenaire GC: manual login

The Partenaire GC login form is protected by an anti-bot check (Drupal Antibot
module) that only accepts a submission after real human interaction. The
scraper therefore never submits it: you log in yourself once, the session is
saved, and the scraper reuses it. There are no Partenaire GC credentials in
`.env`.

```bash
npm run build                               # the command runs from dist/
npm run login:session -- partenaire-gc
```

A browser window opens on the subscriber area: log in, then press Enter in the
terminal (Ctrl+C cancels). The command checks that the login form is gone and
saves the partenaire-gc.com session to `sessions/partenaire-gc.json` (readable
by its owner only — anyone holding this file is logged in as you; cookies of
other sites opened in that window are not saved). It needs a display, so run it on your machine,
not inside the Docker container; the container reads `./sessions` through its
volume.

When the session expires, runs fail with *"Partenaire GC session missing or
expired"*: run the command again — no API restart needed. With `ALERTS_TO`
set, you are emailed when this happens, then reminded once a day until the
session is renewed (see [Operator alerts](#operator-alerts)).

What is scraped: the **"Consultations en cours"** listing of the subscriber area,
every page of it. Per offer: title (profile sought), client (*enseigne —
filiale*), publication date, end of consultation, location (`region`), and in
`description` the code affaire, daily rate, PGC/RFA commission and payment
terms. The offer's URL slug is its `external_id` (some *codes affaire* are
date-like and could repeat). Parsing lives in
`src/scrapers/partenaire-gc.listing.ts`, tested by `npm test`.

`keywords` are matched on our side: an offer is kept when **any** keyword
appears in its title, client or description, ignoring case and accents. To
use the site's own filters instead, set `PARTENAIREGC_SEARCH_URL` to a
`https://partenaire-gc.com/consultations?...` search URL.

## Claude analysis of offers (Partenaire GC)

After each Partenaire GC scrape, every offer **not analysed yet** is opened
(its detail page, with the documents of its « Documents » block: cahier des
charges, annexes — see below) and sent once to Claude (`claude-sonnet-5-5`),
which says whether it belongs to one of these categories and extracts its key
details:

| Category key | Covers |
|---|---|
| `developpement_logiciel_saas` | software development, tech lead, software architecture, SaaS, integration/API, QA |
| `pilotage_it_agile` | IT project management, PMO, MOA/AMOA, product owner, business analyst, Scrum Master, agile coach |
| `data_ia` | data engineering/analysis/science, BI, data governance, machine learning, generative AI |

Infrastructure, network, cloud, cybersecurity, support and non-IT missions are
deliberately **not** matched. The list and its wording live in
`src/analysis/offer-analysis.ts` (`OFFER_CATEGORIES`).

Before Claude, a **free keyword filter** (`src/analysis/it-keywords.ts`) reads
the title, mission text and document text: an offer mentioning none of the IT, software
development, SaaS, agile/IT steering or data/AI terms of the list is set aside
without calling Claude (recorded as `not_relevant`, model `keyword-filter`).
The list favours recall — Claude makes the precise decision. After changing
it, delete the `tender_analyses` rows whose `model` is `keyword-filter` so
those offers are checked again. Measured on 2026-11-14: 5 of 27 open offers
set aside (support, network, accounting…), all correctly.

- **Relevant** offers get summary, skills, seniority, duration, start date,
  remote work and the mission text stored in `tender_analyses`.
- **Not relevant** offers keep only the outcome (no details) — this prevents
  sending them to Claude again.
- **Declined** by Claude (`refused`): recorded once, not retried.
- **Failures tied to the offer** (no mission description and no readable document, unusable answer):
  counted in `tender_analysis_failures`; after 3 attempts the offer is set
  aside (logged) — delete its row there to try again.
- **Outages** (site or API down, timeouts): nothing counted, retried on the
  next run. A rejected request (invalid key, bad parameter, rate limit) stops
  the batch at once; 3 API errors in a row stop it too.

Setup: set `ANTHROPIC_API_KEY` in `.env` (and optionally `ANALYSIS_MAX_PER_RUN`,
default 40: Claude calls per run, among the offers that passed the keyword
filter; `0` runs the filter only). Up to 40 detail pages are read per run. Without a key, offers are still scraped and the run
reports `"analysis": {"error": "ANTHROPIC_API_KEY is not set…"}`.

```bash
curl 'localhost:3000/api/tenders?relevant=true'        # matched offers, with an "analysis" object
curl 'localhost:3000/api/tenders?relevant=false'       # everything else
```

`limit` must be between 1 and 200 (default 50); page with `offset`.

### Offer documents

The documents linked from a detail page (only `partenaire-gc.com/system/files/…`,
5 at most) are downloaded with the session and read **in memory**: PDF with
`unpdf`, Word (.docx) with `fflate`. Their text (contact details masked, 30,000
characters at most) goes to the keyword filter and to the model with the
mission text; a page that only says « see the attached cahier des charges » is
analysed from its documents. Each file is parsed in a short-lived child
process (20 s, killed first if memory runs out), so a malformed or hostile
file cannot stop the API. Only their links are stored (`tender_documents`,
relevant offers only), never their content. Spreadsheets and CV templates to
fill (« matrice CV », « modèle CV ») are neither downloaded nor analysed: their
sample content would pass for the offer's requirements. Other formats (.doc,
.odt…) are attached to the email but not analysed. A document that cannot be
read is logged and the offer is analysed without it. Rationale and limits:
[docs/adr/0007-offer-documents.md](docs/adr/0007-offer-documents.md).

> ⚠️ The API has **no authentication** and now returns the mission texts of
> the paid subscriber area: keep port 3000 reachable from your machine only
> (in Docker, publish it as `127.0.0.1:3000:3000`).

### OpenAI fallback when Claude has a credit problem

When Claude refuses a request for a credit problem — credits exhausted (400
*"credit balance is too low"*), spend limit reached (400 *"reached your
specified API usage limits"*, or 429 `enforced_spend_limit_reached`) or
billing error (402) — and `OPENAI_API_KEY` is set, that offer and the rest of
the run are analysed by OpenAI (`gpt-6-luna` by default, `OPENAI_MODEL` to
change it) with the same prompt, categories and checks. The next run tries
Claude first again. Other Claude errors (invalid key, outage…) do not switch
to OpenAI. Without `OPENAI_API_KEY`, the batch stops as before and the offers
wait for the next run.

The run's `analysis` block then shows `claudeCreditProblem` (Claude's
refusal) and `fallback: { "model": …, "answers": … }` (0 answers: OpenAI failed too), each offer stores the
model that answered (`tender_analyses.model`), and the operator is emailed.
`ANALYSIS_MAX_PER_RUN` counts Claude and OpenAI calls together. Rationale:
[docs/adr/0004-openai-fallback-on-claude-credit-problem.md](docs/adr/0004-openai-fallback-on-claude-credit-problem.md).

Each run's result includes an `analysis` block (counts and tokens used; at
$2 / $10 per million input / output tokens, an offer costs about a cent).
Emails and phone numbers (including obfuscated and foreign formats) are masked
before an offer is sent, in the stored text and in Claude's answers; person
names are not detected. To re-analyse offers (e.g. after changing the categories), delete their
rows from `tender_analyses`; the next run picks them up. Design rationale:
[docs/adr/0001-claude-analysis-of-offers.md](docs/adr/0001-claude-analysis-of-offers.md).

## Operator alerts

Set `ALERTS_TO` to the address that should hear about problems only a person
can fix, or to several addresses separated by commas
(`a@example.fr,b@example.fr`):

| Alert | Sent when | What to do |
|---|---|---|
| *Session Partenaire GC expirée* | a run finds the session missing or expired | `npm run login:session -- partenaire-gc`, then send it to the server ([deployment guide](docs/deployment-vps.md), part 6) |
| *Crédits Claude* | Claude refuses for a credit problem (the subject says whether OpenAI took over) | top up the credits or raise the spend limit in the Claude Console |
| *L'état de la session n'arrive plus dans MyBestConsultant* | MyBestConsultant refused or did not receive the session state (its banner no longer follows the real state) | the email names the answer: token, collection, clock or URL |

The session state is also shown in MyBestConsultant: with `MBC_STATUS_URL`
and `MBC_STATUS_TOKEN` set, each Partenaire GC run sends « valid » or
« expired » to MyBestConsultant (`POST /api/scraper/status`), whose
`/admin/candidats` page shows a red banner while the session is expired, until
a run reads the site again. A run that fails for another reason (site down)
sends nothing, so the last known state stays. Rationale:
[docs/adr/0006-session-state-in-mybestconsultant.md](docs/adr/0006-session-state-in-mybestconsultant.md).

The first occurrence is emailed at once, then one reminder a day (at most
every 20 hours) while the problem lasts; once a run works again the alert is
cleared, so the next occurrence is emailed at once. The state lives in the
`operator_alerts` table. Emails use the `SMTP_*` and `MAIL_FROM` settings
(any recipient domain). One email goes to all the addresses, listed in `To:`.
If the SMTP server refuses some of them, the others still get it, the alert
counts as sent and the log says how many were refused; an entry that is not an
email address stops the startup. A failed email is logged and retried at the
next run; it never fails the run. Empty `ALERTS_TO`: alerts are only logged. Set it
where `SCRAPE_CRON` runs (the VPS): a local run with it set would email too.
Rationale: [docs/adr/0005-operator-alert-emails.md](docs/adr/0005-operator-alert-emails.md).

## Sending relevant offers to MyBestConsultant's AO inbox

Relevant offers (Claude analysis above) are emailed to MyBestConsultant's AO
inbox (`OFFERS_TO`), one offer per email, in the veille's format (labels
« Intitulé », « Client », « Lieu », « Date limite de réponse », headers
`X-Wise-Veille: scraping` and `X-Wise-Veille-Source: partenaire-gc`), so they
follow MyBestConsultant's extraction and appear on its AO page under the
« Scraping » source. Settings: the `SMTP_*`, `MAIL_FROM` and `OFFERS_TO`
variables of `.env.example` (same values as the veille).

```bash
npm run build
npm run ao:send -- --limit 1 --dry-run   # prints the email that would be sent
npm run ao:send -- --limit 1             # sends it
```

Each email carries the offer's documents (downloaded again with the session
when it is sent): PDF, Word, ODT, RTF and PowerPoint files, 10 MB in all, listed
under « Documents joints ». Spreadsheets, CV templates, files over the limit and
documents that cannot be downloaded (expired session included) are listed under
« Documents non joints » with the reason, and the offer is sent anyway.
`--dry-run` names the documents without downloading them.

Most urgent deadline first; offers whose deadline has passed are skipped, and
only partenaire-gc.com links are put in the email. An offer is recorded in
`tender_ao_emails` once the SMTP server accepted it and is not sent again (a
crash right after acceptance can re-send it; MyBestConsultant merges the
duplicate). A message the server refuses for its content is skipped and
retried next time; any other SMTP error stops the run. One run at a time
(`data/ao-send.lock`; delete it only if no run is going on). It is a command,
not an API route: the API has no authentication. Rationale: [docs/adr/0002-offers-to-ao-inbox.md](docs/adr/0002-offers-to-ao-inbox.md).

## Calibrating selectors

The CSS selectors are best-effort based on each platform's known structure.
If a scraper reports *"No listings matched any known selector"*:

1. Set `DEBUG_SCRAPER=1` in `.env` and rerun.
2. Open the dumped HTML in `./debug/<site>-listing-*.html` in your browser.
3. Point the relevant `*_SEARCH_URL` / `*_ROW_SELECTOR` env var at the correct
   URL/selectors (or edit the scraper module directly).
4. Set `DEBUG_SCRAPER=0` again and delete the dumps: every run adds new ones,
   and dumps of logged-in areas (Partenaire GC…) contain paid content and your
   account details. They are written readable by their owner only.

For Maximilien and achatpublic, the most reliable approach is: log in manually
with your browser, navigate to the advanced-search results page, copy that URL
into `MAXIMILIEN_SEARCH_URL` / `ACHATPUBLIC_SEARCH_URL`.

## What I still need from you

To finish wiring the logins, for each site that requires one:

- **Maximilien** — your enterprise account login (email/identifiant + password)
- **AW Solutions** — your "Identifiant" + password from marches-publics.info
- **achatpublic.com** — your Identifiant + password

Put them in `.env` (never commit that file). If any site uses 2FA/CAPTCHA,
tell me which — the login flow will need a manual first pass (headed mode:
`HEADLESS=false`, or paste a saved session into `./sessions/`).

## Notes & limits

- Only **reading/listing** tenders is automated — no bid submission, no DCE
  mass-download (those steps typically require qualified eIDAS certificates).
- Data is deduplicated on `(site, external_id)`; `first_seen_at` lets you
  query only-new tenders via `?since=`.
- e-marchespublics: the public homepage list is scraped; the account-based
  filtered search can be added the same way as the other logins.
