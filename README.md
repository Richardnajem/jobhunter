# JobHunter

One project for job applications, built by merging **JobAutoFill** (the MV3
browser extension) with the **LinkedIn Job Scraper UAE** (the Python
Playwright tool). The browser extension is the engine that touches pages; the
Electron console is the hub that keeps everything in one local file.

Nothing leaves your computer: no accounts, no cloud, no telemetry. Local AI
runs through LM Studio (or Ollama), and the two halves talk over a loopback
bridge.

---

## What it does

**Reads every open tab.** The popup's *Read all tabs* pass walks every browser
tab, works out which are job pages (30+ board and ATS adapters), captures the
posting (title / company / location, from schema.org `JobPosting` markup when
present), reads each tab's field inventory, and stores the job records.

**Autopilot on any board.** LinkedIn, Indeed, Bayt, Naukri, GulfTalent,
Glassdoor, Wellfound, Dice, Monster, ZipRecruiter, SEEK, Reed, StepStone, Jora,
Dubizzle — plus the ATS platforms applications actually live on (Greenhouse,
Lever, Workday, SmartRecruiters, iCIMS, Taleo, Workable, Recruitee, Jobvite,
BambooHR, Ashby, Personio, SuccessFactors, Oracle, Zoho Recruit) and a generic
adapter for company career pages. Per tab it:

1. classifies the page (listing vs. application form),
2. clicks Apply (board selectors → learned selectors → visible text),
3. fills each step from your CV + remembered answers, answers open questions
   with the local model, and optionally falls back to a vision model on a
   screenshot,
4. clicks Next/Continue through multi-step forms,
5. **stops before the final Submit** so you review and send it.

**Three autonomy modes**

| Mode | What happens |
|---|---|
| `fill-only` | Fills everything, clicks nothing. |
| `fill-and-step` *(default)* | Fills and steps through, never touches Submit. |
| `full` | Everything including the final Submit. |

Enable `full` only for sites you trust. The submit gate is deliberately
paranoid: any control that *might* be Submit is classified as Submit, and
Submit is never clicked outside `full`. A click on Submit only counts as an
application when the site shows a confirmation.

**CV-matched search → apply.** Open your LinkedIn Jobs results (or Indeed
results) as usual, then popup → *Tabs & Autopilot* → **⚡ Apply to matching
jobs**. It reads the results list, scores every posting against your saved CV
(role families — operations, sales, account management, business development,
customer success, admin/coordination — plus seniority, your target titles and
any extra keywords you add), and opens **only the matches** as their own tabs:

* **Easy Apply** → the modal is filled, stepped through Next / Review, and
  submitted (only when “Submit matched applications” is ticked).
* **Normal Apply** → the employer tab the posting opens is followed, filled and
  submitted there — the tab is identified by `openerTabId` (or by not existing
  when the run started), never by “a tab appeared”.

Every posting it skips is listed with its score and the reason (*Preview CV
matches* shows the same list without touching anything). Minimum score, max
matched jobs per run, extra/exclude keywords and the family list live in
*Settings → Autopilot → Matched job search*. A results page is never treated as
an application: autopilot refuses it by name and points here.

A results page is never stored as a saved job (reopening one used to produce a
tab stuck on *No results found*), and a posting's tracking params no longer make
it look like two: one posting is one row, one tab.

Agreement/consent checkboxes (*I agree to the terms/privacy policy*) are never
ticked for you — the run reports the skip and leaves it to you, so a submitted
application never contains a legal statement the engine chose.

If **Preview CV matches** reports *0 postings*, the popup also prints what the
page actually held (job links, list items). Two different repairs follow: no
links means the list has not rendered (scroll it once) or the page is a sign-in
wall; links but no postings means the site re-skinned its cards — the parser
falls back to reading each `/jobs/view/` link's card text, so scroll once and
press Preview again. *Settings → Errors* keeps the same numbers.

On the console's **⚡ Start auto-applying**, "9 failed" is not the whole answer:
the last run is listed under the header with one row per tab and the reason it
produced (blocked site, already applied, PDF/store page, a results page that
belongs to the search flow), and the same reasons are in *Runs* and *Errors*.

**Learns from its mistakes.** Two layers, both stored per site:

* *Heuristic* — every apply/next/submit attempt is filed as a success or
  failure. Selectors that worked are tried first next time; answers a site
  accepted are reused; a *rejected* answer never overwrites a good one.
* *LLM reflection* — when a step stalls, a trimmed page outline plus what was
  tried goes to the local model, which returns JSON lessons. Those start with
  lower confidence, so a hallucinated selector is out-voted by real evidence
  and ages out.

**Error logging that says where.** Failures are grouped by *(site, stage)* with
a repeat count, visible in the popup, in *Settings → Errors*, and in the desktop
console. "Ask AI" turns a stored failure into lessons without needing the page
open.

**Model roles (LM Studio / any OpenAI-compatible server).**

* Text — questions, cover letters, failure reflection. Hermes presets ship
  (Hermes 3 8B/70B, Hermes 2 Pro 8B / Mistral 7B, OpenHermes 2.5) plus
  Qwen2.5 7B Instruct for strict JSON.
* Vision — screenshots. Qwen2.5-VL / Qwen2-VL 7B, Gemma 3 12B, Llama 3.2 11B
  Vision, LLaVA 1.6, MiniCPM-V 2.6, Pixtral 12B.

Hermes models are text-only. If a screenshot is needed and no vision model is
selected, the run says so in the Errors tab instead of quietly doing nothing.

**Desktop console (Electron).** Dashboard, Jobs, Applications, Q&A Memory,
Lessons, Errors, Runs, Models, and Data & Sync — plus the original **screen-OCR
filler** for non-web apps (*Screen Fill*). It reuses the extension's storage
layer over a JSON file, so a lesson learned in the browser is byte-identical to
one learned on the desktop. The loopback bridge
(`http://127.0.0.1:8787`, loopback only) syncs both directions: *Push to
desktop* / *Pull from desktop* in **Settings → Data & Sync**.

---

## Layout

```
JobHunter/
├─ extension/            MV3 browser extension (Opera GX / Chrome / Edge / Firefox)
│  ├─ manifest.json      loads the libs + content scripts in order
│  ├─ background.js      LLM proxy, all-tabs scan, run-all queue, bridge client
│  ├─ lib/
│  │  ├─ models.js       Hermes + vision presets, role resolution
│  │  ├─ jobboards.js    board/ATS adapters, job capture, results-list reading
│  │  ├─ matching.js     CV ↔ posting scoring for the search driver
│  │  ├─ learning.js     lessons, heuristic + LLM reflection
│  │  ├─ storage.js      the single source of truth for all saved state
│  │  ├─ jaflog.js       console + ring-buffer + structured error filing
│  │  └─ prompt.js       prompt building
│  ├─ content/
│  │  ├─ content.js      fill engine (exposes globalThis.JafActions)
│  │  ├─ autopilot.js    apply orchestrator + submit gate
│  │  ├─ detector.js     field detection
│  │  └─ widget.js       the in-page ⚡ button
│  ├─ popup/             This page + Tabs & Autopilot
│  ├─ options/           CV, Resume, Memory, Tracker, AI, Models, Autopilot,
│  │                     Learning, Logs, Errors, Data (panels.js = new tabs)
│  └─ test/              node --test suites
└─ desktop/              Electron console
   ├─ main.js            store shim over extension libs, bridge server, IPC
   ├─ preload.js         consoleApi + bridge (screen-fill) APIs
   └─ renderer/          index.html/app.js = console; ocr.html/ocr.js = Screen Fill
```

## Setup

**Windows one-click:** double-click `start.bat` in this folder. It installs
dependencies on first run, checks the sources, runs every unit test, builds
`extension/dist/extension`, opens the desktop console, then loads JobHunter into
**your own Opera GX** — option 1, with no prompt and no countdown, because that is
the only profile that can see your tabs and logins. For the isolated test profile
(`extension/opera-gx-profile`, no tabs and no logins) run `start.bat test`. It
then keeps the dev watcher running so saving a file rebuilds and hot-reloads the
extension. Ctrl+C in that window stops it.

Manual equivalent:

```bash
npm run install:all        # extension + desktop dependencies

# 1. build the extension and load it
npm run build              # -> extension/dist/extension
npm run gx:mine             # builds and loads it into YOUR Opera GX profile
npm run gx                  # ...or into an isolated test profile (no tabs, no logins)

# 2. start the desktop console (optional, for sync + screen OCR)
npm run desktop
```

### Which profile it loads into (this is the whole "it does nothing" story)

Opera GX keeps each profile's tabs, logins and extensions to itself. An
isolated profile is a second browser: it starts with no tabs and no LinkedIn
session, so scanning there finds nothing and applying stops at every sign-in
wall. **`npm run gx:mine` loads JobHunter into your own Opera GX**, which is the
profile holding your open tabs and the LinkedIn you are signed into — that is
the one to use for real work.

Two things to know:

* **Opera GX must be closed when you run it.** A browser that is already open
  ignores the extension flag (the new process just hands its window to the
  running one), which is precisely the "it opens GX but never scans" symptom.
  `npm run gx:mine -- --restart` closes GX for you; it reopens your session.
* **The load lasts for that session.** To have JobHunter permanently in your own
  GX, load it once by hand — `chrome://extensions` → Developer mode → *Load
  unpacked* → `extension/dist/extension`. The launcher prints the path and puts
  it on the clipboard.

After launching, the launcher proves what happened instead of guessing: it
opens the extension's popup through the browser's own debugging port and fails
loudly if the popup does not render, then reports how many of your tabs the
window can see (`✓ JobHunter is loaded — 14 open tab(s), 2 of them LinkedIn`).

`npm run gx` (no `:mine`) keeps the dedicated `extension/opera-gx-profile/`
folder: ideal for trying a change without touching your daily browser. Opera GX
is Chromium-based and takes MV3 extensions unchanged; if a profile asks to
allow sideloaded extensions once, click allow. Firefox works too (the
`lib/api.js` shim prefers `browser`).

Then open *Settings → Models*, point the endpoint at LM Studio, use a Hermes
preset for text and a vision preset for screenshots, and press *Test
connection*.

## Verifying

```bash
npm run verify             # syntax + manifest check, all unit tests, build
npm run check              # extension: every .js file + manifest references
npm test                   # extension (181 tests) + desktop (7 tests)
npm run build              # assembles dist/extension and syntax-checks the output
npm run e2e                # browser end-to-end suites (add --gx for Opera GX)
npm run e2e:gx             # the same suites inside Opera GX itself
```

Suites: field-type matrix, autopilot (submit gate, run-all queue, failure reasons,
popup + settings UI), AI answering, and login/vault. All four run in Chrome and in
Opera GX.

## Logins, passwords and account creation

```
popup → 🔐 Log in     (only shown on a page that has a password field)
```

Two hard facts shape this:

* **A browser extension cannot read Opera's or Chrome's saved passwords.** No such
  API exists for extensions (`chrome.passwordsPrivate` is Chrome-settings UI only).
  The extension therefore ships its own vault: `lib/credentials.js` stores your
  logins encrypted at rest (AES-GCM-256, key derived from your passphrase with
  PBKDF2-SHA256), and keeps the derived key only in `chrome.storage.session`, which
  the browser wipes on exit — so a restart leaves the vault locked. Open the popup
  on a sign-in page, unlock once, and the login is filled on request.
* **Autopilot never types a password.** A page with a password field is refused with
  "this page is behind a login — sign in from the popup, then run autopilot again".
  The sign-in button is only pressed when you tick *Click the sign-in button too*.
  Secrets never go to a model, never leave the machine, and never reach the log
  buffer (`tools/e2e-login.js` fails the build if either regresses).

What this does **not** do: it cannot solve CAPTCHAs, cannot read email/SMS
verification codes, and creating a brand-new account on a site is still your call —
the vault signs you in to accounts you already have, it does not register new ones
for you on sites whose terms forbid automated sign-up.
```

## Safety rules that are not negotiable

* The fill engine never touches passwords, SSNs, payment data, agreement or
  certification controls — and autopilot re-checks the same labels before
  clicking.
* Autopilot never clicks a control it classified as Submit unless the mode is
  `full`.
* Human-like delays between actions are kept (`delayMinMs`/`delayMaxMs`);
  shortening them to zero is how accounts get flagged.
* LinkedIn and similar sites require **manual login**. No credentials are ever
  stored or typed by this tool.
* The desktop bridge binds to `127.0.0.1` only — nothing on your network can
  reach it.

## Where the merged code came from

| Capability | Origin | Landed in |
|---|---|---|
| Field detection + filling, Q&A memory, tracker | JobAutoFill | `content/detector.js`, `content/content.js`, `lib/storage.js` |
| Local-AI answers, vision assist, prompts | JobAutoFill | `lib/prompt.js`, `background.js` |
| Screen OCR filler | JobAutoFill desktop app | `desktop/renderer/ocr.*` |
| Search/detail extraction, Easy Apply flow, anti-detection pacing | LinkedIn scraper | `lib/jobboards.js` (per-board flow + selectors), `content/autopilot.js` (step machine, delays) |
| Q&A learning | LinkedIn scraper | `lib/learning.js` (per-site answers) |
| Error handler + logger | LinkedIn scraper | `lib/jaflog.js` failure filing, `errors` store, Errors tabs |
| Analytics/dashboard, models/profiles config | LinkedIn scraper | desktop console views, `lib/models.js`, `lib/storage.js` |
| GUI | LinkedIn scraper (CustomTkinter) | rebuilt as the Electron console (`desktop/`) |

The Python/Playwright codebase itself is not vendored here — its *logic* was
ported. If you still want Playwright-grade scraping of a single site, keep the
original project alongside this one; the two no longer share state
automatically.
