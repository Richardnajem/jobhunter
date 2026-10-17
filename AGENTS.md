# AGENTS.md — JobHunter (merged extension + desktop console)

> **AI/human orientation.** What each part is and **which file to edit**.
> Feature overview and setup live in [`README.md`](./README.md).
>
> **Read [`CODE_MAP.md`](./CODE_MAP.md) first.** It is a *generated* index of every
> file (purpose, line count, exported globals, message handlers) plus the exact
> line number of the symbols you are most likely to need. `npm run map`
> regenerates it and `npm run verify` fails if it is stale — so it can be trusted
> instead of scanning the tree. Reading that, plus the one file it points at, is
> the fastest path to any change.

## What this is

The merge of `JOB EXTE/` (MV3 autofill extension) and `Linkedin/` (Python
Playwright scraper). One project, two halves:

1. **`extension/`** — the engine. Fills any job form, answers questions with a
   local model, drives whole multi-step applications ("autopilot"), reads every
   open tab, learns from failed runs. Runs in Opera GX / Chrome / Edge / Firefox.
2. **`desktop/`** — the Electron console. Same jobs/applications/answers/lessons/
   errors in one local JSON file (it *loads the extension's own libs*), the
   screen-OCR filler, and the loopback bridge the extension syncs with.

**Stack:** vanilla JS + Chrome MV3 (no bundler), Node's built-in test runner,
Electron, LM Studio (OpenAI-compatible) for local AI. No cloud, no accounts.

## Layout

| Path | What it is |
|---|---|
| `extension/manifest.json` | MV3 manifest. **Script load order matters** — see Gotchas. |
| `extension/background.js` | Service worker: LLM proxy + vision routing, all-tabs scan, run-all queue, error/lesson ingestion, bridge client |
| `extension/lib/models.js` | Hermes text presets, vision presets, `resolveVisionModel`, sampling per role |
| `extension/lib/jobboards.js` | Board/ATS registry, selector + hint merging, allow/block lists, job capture |
| `extension/lib/learning.js` | Lesson ordering/scoring, per-site answers, error filing, LLM reflection prompt + parsing |
| `extension/lib/storage.js` | **The single source of truth** for all state: settings, profile, memory, tracker, jobs, lessons, errors, tabRuns, export/import |
| `extension/lib/jaflog.js` | Console + storage ring buffer + `JafLog.fail(stage, msg, detail)` |
| `extension/lib/prompt.js`, `schema.js`, `image.js`, `api.js` | Prompts, field schema, image shrink, cross-browser shim |
| `extension/content/content.js` | Fill engine. Exposes `globalThis.JafActions` at the end of the file |
| `extension/content/autopilot.js` | Orchestrator: page classification, control finding, **submit gate**, step loop |
| `extension/content/detector.js` | Finds and classifies fields |
| `extension/content/widget.js` | The in-page ⚡ button |
| `extension/popup/` | Popup: *This page* view + *Tabs & Autopilot* view |
| `extension/options/options.html/.js` | Original settings tabs (CV, Resume, Memory, Tracker, AI, Autofill, Logs, Data) |
| `extension/options/panels.js` | **The new tabs**: Models, Autopilot, Learning, Errors, desktop sync. Own IIFE |
| `extension/scripts/build.js` | Copies runtime files → `dist/extension`; **add new runtime files to `RUNTIME_FILES`** |
| `extension/scripts/open-gx.js` | Builds and launches Opera GX with the extension loaded (private profile) |
| `extension/scripts/check.js` | Syntax-checks every .js + validates manifest references |
| `extension/test/*.test.js` | `node --test` suites |
| `desktop/main.js` | Store shim (`chrome.storage.local` over JSON) + loads extension libs + bridge server + IPC |
| `desktop/preload.js` | `consoleApi` (console) and `bridge` (screen-fill) |
| `desktop/renderer/index.html` + `app.js` + `styles.css` | The console GUI |
| `desktop/renderer/ocr.html` + `ocr.js` + `ocr.css` | Original screen-OCR filler |
| `desktop/test/store.test.js` | Proves the desktop reuses the extension data layer |

## Where to edit

| I want to change… | Edit |
|---|---|
| Which fields are found / how labels are read | `extension/content/detector.js` |
| How fields get filled | `extension/content/content.js` |
| Add a job board or fix its selectors | `extension/lib/jobboards.js` (add one object to `BOARDS`) |
| The apply/step sequence, the submit gate, delays | `extension/content/autopilot.js` |
| Autonomy modes, per-run caps, board allow/block | `extension/lib/storage.js` (`DEFAULT_SETTINGS.autopilot`) + Autopilot panel in `extension/options/panels.js` |
| What a lesson is / how confidence moves | `extension/lib/storage.js` (`saveLesson`) |
| Which selector is tried first | `extension/lib/learning.js` (`orderSelectors`, `selectorScore`) |
| The reflection prompt or its JSON contract | `extension/lib/learning.js` (`buildReflectionMessages`, `parseReflection`) |
| Add an LLM provider / model preset | `extension/lib/models.js` + `extension/background.js` (`llmComplete`) |
| Text vs. vision model routing | `extension/background.js` (`llmComplete` role block) + `lib/models.js` (`resolveVisionModel`) |
| All-tabs scan / run-all queue | `extension/background.js` (`scanAllTabs`, `runAutopilotOnTabs`) |
| Popup behaviour | `extension/popup/popup.js` |
| A settings tab | `extension/options/panels.js` (+ its section in `options.html`) |
| Logging / structured errors | `extension/lib/jaflog.js`, then `errors` store in `storage.js` |
| Desktop console view | `desktop/renderer/app.js` |
| Desktop ↔ extension sync | `desktop/main.js` (`startBridge`, `/sync`, `/snapshot`, `/health`) |
| Screen OCR filler | `desktop/renderer/ocr.js` |

## Build & test

```bash
npm run verify     # code-map freshness + syntax + unit tests + build  (run before saying "done")
npm run verify:all # verify + real-browser E2E + the Electron UI walk-through (slow, thorough)
npm test           # extension 181 tests + desktop 7 tests
npm run check      # every .js file syntax + manifest references + icons
npm run build      # -> extension/dist/extension (Load unpacked)
npm run verify:ui  # boots the console, walks all 10 views, fails on render errors
npm run e2e        # browser E2E: field matrix + autopilot + AI + login/vault (--gx for Opera GX)
npm run e2e:gx     # the same four suites inside Opera GX itself
start.bat          # Windows one-click: check, test, build, console, Opera GX, watcher
npm run gx         # build + launch Opera GX with it loaded
npm run desktop    # start the Electron console
npm run map        # regenerate CODE_MAP.md after adding/moving files
```

## Review log — what the last pass verified and fixed

Every item below was found by running the suites against real browsers and a real
Electron window, then fixed and re-verified. Keep them in mind when editing.

| Finding | Where | Status |
|---|---|---|
| `fillLocal()` is `async` but was called without `await`, so every "N fields filled" count concatenated as `[object Promise]` (popup text + tracker counts were garbage) | `content/content.js` `fillAll` | fixed |
| `St` was never defined in the service worker, so *every* `St.*` call (tracker writes, all-tabs scan, all data handlers) threw a `ReferenceError` that callers swallowed | `background.js` | fixed |
| `clickElement` dispatched a synthetic click **and** called `el.click()` → two click events per action, i.e. double-advanced steps and potentially a double-submitted application | `content/autopilot.js` | fixed + guarded by E2E (`every action fired exactly one click event`) |
| A rejected answer for a question overwrote the answer known to work | `lib/storage.js` `saveLesson` | fixed (`rejectedValues`) |
| A lesson from a real success started at exactly the apply threshold, so it never took effect | `lib/storage.js` `saveLesson` | fixed (first success starts above it) |
| `parseReflection` capped *inspected* lessons instead of *kept* ones, so junk in the model's list starved real lessons | `lib/learning.js` | fixed |
| Selector lessons with a non-role key (`notarole`) were stored as if usable | `lib/learning.js` | fixed |
| A successful fix never cleared the error it answered (roles `next`/`apply` vs. stages `step`/`find-apply`) | `lib/learning.js` `ROLE_STAGES` | fixed |
| `isHermes()` crashed on non-Hermes ids (`Boolean(...).toLowerCase`) | `lib/models.js` | fixed |
| A partial settings push from either side could leave a half-populated config; a partial bundle could blank the other side's keys | `lib/storage.js` `importAll`, `desktop/main.js` `importBundle` | fixed |
| Two console cells rendered `[object HTMLSpanElement]` (a tag element passed as text) | `desktop/renderer/app.js` | fixed + guarded by the UI walk-through |
| `popup.js` injected a stale 7-file list, so the page had **no** content script and the popup showed 0 counters + "Ready — click Autofill this page" on every site | `lib/api.js` + `popup.js` + `background.js` | fixed (the list is read from the manifest now) |
| A refused single-tab run left **no** run-history row, and every refusal was filed as stage `unknown` | `background.js`, `lib/learning.js` | fixed |
| One run was written to the history twice (worker + page), so a failure could be masked by a success-shaped second row | `lib/storage.js` `appendTabRun` | fixed (merge, failure wins) |
| The vault sign-in wrote the password into the `jafLogs` ring buffer in plaintext | `lib/jaflog.js`, `detector.js`, `content.js` | fixed + guarded by `tools/e2e-login.js` |
| A submitted application was never recorded, so "what have I applied to?" was missing the applications the extension made itself | `content/autopilot.js` `logSubmittedApplication` | fixed |

Known limits (deliberate, not bugs): cross-origin iframes are only reachable
through the frame bridge, so autopilot reports when a control is out of reach;
sign-in walls are refused by autopilot and signed into on request from the vault
(an extension cannot read Opera's/Chrome's own saved passwords — no such API
exists); CAPTCHAs and email/SMS verification cannot be solved or read; and
`full` autonomy still refuses nothing but the safety rules in the table above.

## Gotchas

* **Content-script load order is load-bearing.** `lib/api.js` → `schema.js` →
  `storage.js` → `jaflog.js` → `prompt.js` → `models.js` → `jobboards.js` →
  `learning.js` → `detector.js` → `widget.js` → `content.js` → `autopilot.js`.
  `jaflog` needs `StorageLib`; `autopilot` needs `JafActions` from `content.js`.
  **`manifest.json` is the single source of truth for that list**: popup,
  background and `lib/devreload.js` all call `globalThis.jafContentScriptFiles()`
  (`lib/api.js`), which reads `manifest.content_scripts[].js`. Add a runtime file
  to the manifest and `scripts/build.js` (`RUNTIME_FILES`) — there is no third
  copy to forget. (Before this, the popup injected only 7 of 13 files and killed
  content.js with `jafLog is not defined`; `test/content-files.test.js` fails if
  the fallback ever drifts from the manifest.)
* **The submit gate is the safety boundary.** `classifyControl` in
  `content/autopilot.js` resolves ambiguity to `'submit'` on purpose. Never
  loosen it, and never let a code path click a submit outside mode `full`.
  `test/autopilot.test.js` guards this — keep those assertions intact.
* **Passwords: vault only, never autopilot.** The detector still skips password
  fields and autopilot still refuses `SENSITIVE_RE` labels. The one exception is
  the explicit sign-in flow: `lib/credentials.js` (AES-GCM vault, key in
  `chrome.storage.session`), background `vault.*` handlers, `content.js`
  `applyLogin`, and the popup's 🔐 Log in box. A page with a password field makes
  autopilot refuse with a named reason. **Secrets must never reach a log or a
  model**: `content.js` wraps the fill in `JafLog.withRedaction()`, `detector.js`
  redacts password values, and `tools/e2e-login.js` fails if a secret shows up in
  `chrome.storage.local`. SSN / payment / agreement controls remain untouched.
* **Hermes is text-only.** A screenshot sent to a Hermes model must fail with a
  readable reason, never silently. Covered by `test/models.test.js`.
* **Don't re-implement the data layer in `desktop/`.** `main.js` installs a
  chrome.storage shim and requires the extension's `storage.js`/`learning.js`.
  Add a store key in one place only.
* **Bridge binds to 127.0.0.1.** Keep it loopback-only; it has no auth.
* **CORS matters on the bridge**: the extension calls from a
  `chrome-extension://` origin, so `/sync` needs `Access-Control-Allow-Origin`
  and must answer `OPTIONS`.
* **Lesson semantics:** a rejected *different* value must never overwrite a
  value known to work (`saveLesson`). A first successful observation starts
  above the 0.5 apply threshold; LLM lessons start below it.
* **Learning must work with no LLM running.** `heuristicLessons` is the
  always-on path; reflection is the optional layer.
* **Frames.** Cross-origin iframes are reached through the existing frame
  bridge in `content/content.js`; `autopilot.js` only searches the top frame
  plus same-origin frames and open shadow roots, and reports when that isn't
  enough.
