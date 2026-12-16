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
| `extension/popup/` | Popup: **three tabs** — *Page*, *Apply* (autopilot + registered jobs + advanced, one panel) and *Progress* (live step timeline, run history, console sync) |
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
| Which fields are found / how labels are read | `extension/content/detector.js` (`computeLabelFor`; a group heading such as "Experience" is never a field's label — see `isSectionHeading`) |
| A failed save the user must be told about | `extension/lib/storage.js` (`reportWriteFailure`) → `extension/background.js` (`storageHealthReport`) → Settings → Data ("Storage health") and the popup's warning line |
| Which widget types are proven to fill (contenteditable, datalist, native date, multi-select, checkbox group, ARIA combobox, number) | `extension/tools/e2e-field-matrix.js` (`FIXTURES`) + `extension/demo/fixtures/form-field-types.html` |
| Which answers are *learned* from what the user types | `extension/content/content.js` (`scheduleCapture`, `capturedValue`, `doCapture`) |
| Which values **and questions** are refused as junk (`diididi`, `asdf`, `test`) | `extension/lib/schema.js` (`junkAnswerReason`, `junkLabelReason`, `isKeyboardRun`) — two pure rules used by `content/content.js` (`doCapture`, `learnField`, `teachField`), `lib/storage.js` (`saveMemoryEntry`) and the AI path. A label is judged only as a **single token**, so a real sentence ("Do you require sponsorship?") is always a question. `pruneJunkAnswers` (run at start-up with the duplicate merge, and by Settings → Memory → **Remove junk**) drops rows whose value *or* label is junk. `test/answer-quality.test.js` pins refused and kept values and labels |
| Which controls autopilot may click (roles, refusals, dialog scoping, no re-click) | `extension/content/autopilot.js` (`NEVER_CONTROL_RE`, `isUsableControl`, `activeScope`, `findByText`, `findControl`) |
| One question, one answer / answer-memory clean-up | `extension/lib/storage.js` (`saveMemoryEntry`, `pruneMemoryDuplicates`) |
| What a results page may and may not do (read only — never fill, never change sort/filters) | `extension/content/content.js` (`isResultsListPage` → `blockedHere`) |
| Which answers are learned from values **already on the page** (pre-filled forms) | `extension/content/content.js` (`learnPrefilled`, `PREFILL_SKIP_RE`); called by `fillAll` and before every autopilot step |
| When an existing value may be replaced | `extension/content/content.js` (`shouldFill`, `filledByUs`) |
| How fields get filled | `extension/content/content.js` |
| Add a job board or fix its selectors | `extension/lib/jobboards.js` (add one object to `BOARDS`) |
| The apply/step sequence, the submit gate, delays | `extension/content/autopilot.js` |
| Which job title/description counts as "a match for my CV" | `extension/lib/matching.js` (families, weights, seniority, exclude list; a title with no family hit is rescued by family keywords in the **description**, capped at 60) |
| Recognising a job page by its keywords (unknown careers sites) and choosing the saved CV for that job | `extension/lib/jobcontext.js` (`SIGNALS`, `analyze`, `isJobPlaceUrl`, `extractJobFromDocument`, `chooseProfile`); wired in `content/content.js` (`refreshJobContext`), `content/autopilot.js` (`keywordJob`), `lib/prompt.js` (`buildJobContext`) |
| Which pages the extension works on by itself (job pages only, or everywhere) | `content/content.js` (`jobPageHere`, `activeHere`) + `lib/jobcontext.js` (`isJobPlaceUrl`) + `settings.autofill.jobPagesOnly` (Settings → Autofill); the gates are asserted in `extension/scripts/check.js` |
| Tailoring the CV words **automatically** for every posting the run opens | `extension/lib/tailor.js` (`autoTailor`) + `content/content.js` (`applyAutoTailor`, called from `reloadData` after `refreshJobContext` chooses the CV) + `settings.autofill.autoTailor` (default on). The added line uses ONLY words the CV already contains, so nothing is claimed that the user did not write; the CV file is never rewritten. `test/tailor.test.js` pins both halves |
| Changing a CV's **words** for one job without touching its design (Settings → Resume → *Tailor CV words*, a developer tool) | `extension/lib/tailor.js` (`replaceWords`, `missingKeywords`, `WORD_ONLY_NOTE`) + `extension/options/options.js` (`tw-*`, `initTailorTool`) + `lib/storage.js` (`setJobResume`, `jobForUrl`) + `content/content.js` (`applyTailoredResume`). The words are stored on the **job row**, never on the CV, so the master CV and its uploaded file are unchanged; `test/tailor.test.js` pins word-only output |
| Adding / editing the saved CVs per job category | Settings → Resume → **My CVs** (`options/options.js` `renderCvLibrary`, `cvv-*` handlers); stored as `profile.cvVariants` (`lib/storage.js`) |
| The registered-jobs list and the user's apply / not-for-me decision | `extension/lib/storage.js` (`saveJob` keeps score/reason/description/decision; `setJobDecision`) + `extension/popup/popup.js` (the list, “Apply to my picks” → `autopilot.apply-jobs`) |
| Reading a posting's own description before applying | `extension/content/autopilot.js` (`readJob`, `read-job` message) + `extension/background.js` (`readPostingDescription`, inside `runPostingsSequentially`) |
| Reading a results list into postings (cards, Easy Apply / Applied badges) | `extension/lib/jobboards.js` (`jobsFromSearchDocument`, `isSearchResults`) |
| The search run: results page → CV matches → open each posting → apply | `extension/background.js` (`collectSearchMatches`, `startAutoApplying`) |
| The one results page a run opens (filters → URL, forced to page 1) | `extension/lib/searchurl.js` (`build`, `pageOne`, `sameSearch`) |
| One-page / job-by-job driving: the single search tab, then one posting tab at a time | `extension/background.js` (`ensureSearchTab`, `runPostingsSequentially`) |
| Following an external Apply into the employer's tab | `extension/background.js` (`followExternalApply`) + `autopilot.js` (`handoffToExternalTab`) |
| Autonomy modes, per-run caps, board allow/block | `extension/lib/storage.js` (`DEFAULT_SETTINGS.autopilot`) + Autopilot panel in `extension/options/panels.js` |
| What a lesson is / how confidence moves | `extension/lib/storage.js` (`saveLesson`) |
| Which selector is tried first | `extension/lib/learning.js` (`orderSelectors`, `selectorScore`) |
| The reflection prompt or its JSON contract | `extension/lib/learning.js` (`buildReflectionMessages`, `parseReflection`) |
| Add an LLM provider / model preset | `extension/lib/models.js` + `extension/background.js` (`llmComplete`) |
| Text vs. vision model routing | `extension/background.js` (`llmComplete` role block) + `lib/models.js` (`resolveVisionModel`) |
| All-tabs scan / run-all queue | `extension/background.js` (`scanAllTabs`, `runAutopilotOnTabs`) |
| The **Advanced apply** tab (read my tabs, tick them, run with the local text + vision models) | `extension/popup/popup.js` (`scanAdvancedTabs`, `renderAdvancedTabs`, `advRun`) + `extension/background.js` (`tabEligibility` `allowUnrecognized`, `runAutopilotOnTabs` `advanced` + `override`) |
| Popup behaviour | `extension/popup/popup.js` |
| The popup's **Progress** tab (live steps, run history, console sync) | `extension/popup/popup.js` (`recordStep`, `renderSteps`, `renderRunHistory`, `syncNow`) + its section in `popup.html`; each run row also stores the LLM provider/model/vision model/temperature and the extension build that produced it (`appendTabRun` in `lib/storage.js`) |
| The desktop console's theme (palette, accents, card/topbar treatment) | `desktop/renderer/styles.css` — tokens in `:root`, refresh overrides in the `UI refresh` block at the end |
| A settings tab | `extension/options/panels.js` (+ its section in `options.html`) |
| Logging / structured errors | `extension/lib/jaflog.js`, then `errors` store in `storage.js` |
| Desktop console view | `desktop/renderer/app.js` |
| Desktop ↔ extension sync | `desktop/main.js` (`startBridge`, `/sync`, `/snapshot`, `/health`) + `background.js` (`scheduleBridgePush`, the `storage.onChanged` listener) |
| Screen OCR filler | `desktop/renderer/ocr.js` |

## Build & test

```bash
npm run verify     # code-map freshness + syntax + unit tests + build  (run before saying "done")
npm run verify:all # verify + real-browser E2E + the Electron UI walk-through (slow, thorough)
npm test           # extension 298 tests + desktop 27 tests
npm run check      # every .js file syntax + manifest references + icons
npm run build      # -> extension/dist/extension (Load unpacked)
npm run verify:ui  # boots the console, walks all 10 views, fails on render errors
npm run e2e        # browser E2E: field matrix + autopilot + AI + login/vault (--gx for Opera GX)
npm run e2e:gx     # the same suites inside Opera GX itself
npm run e2e:one-page # one search page at page 1 → jobs worked one at a time (real browser, openssl)
npm run e2e:health # a failed save → worker → Settings → Data + the popup's warning (real browser)
npm run e2e:search # results page → CV matches → Easy Apply + external apply, real browser
                   # (needs openssl for a local https://www.linkedin.com; set CHROME_PATH to a
                   #  Chromium that supports CDP Extensions.loadUnpacked — branded Chrome 137+
                   #  ignores --load-extension)
start.bat          # Windows one-click: check, test, build, console, Opera GX (own profile,
                   #  no prompt — `start.bat test` for the isolated one), watcher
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
| The only launcher loaded the extension into an isolated profile, so "read all tabs" found nothing and auto-apply never opened LinkedIn — the extension was running in a browser with none of the user's tabs or logins | `scripts/open-gx.js` (`--my-profile`, verified load) | fixed |
| "Nothing ran" gave no next step when no job page was open at all (or the job tabs sat in another profile) | `popup/popup.js` `describeQueue` | fixed (hint names both cases) |
| `lib/matching.js` was imported by the service worker but missing from the build list, so `importScripts` threw and the extension loaded with **no background at all** — popup fine, every action dead | `scripts/build.js` `RUNTIME_FILES` | fixed, and `scripts/check.js` now fails if any `importScripts`/manifest/page script is missing on disk or from the build |
| "Did the form open?" used `counts.total > 0`, which is already true on a listing (header search box, hidden modal). External Apply never handed off, so the employer page was never filled | `autopilot.js` `visibleFieldCount` | fixed (2 visible fields or an open dialog) |
| A clicked Submit was recorded as an application even when a validation error was what changed the DOM | `autopilot.js` `submissionConfirmed` | fixed (only a visible confirmation counts, and the dialog is dismissed) |
| A LinkedIn posting with no Easy Apply ran to "no Apply control" because the employer form opened in another tab | `autopilot.js` + `background.js` | fixed (`apply.external` handoff: openerTabId/baseline tab diff → inject → run there) |
| The employer-tab application was named after the ATS heading ("Apply for this role") in the tracker, because the fill path logged it first | `storage.js` `addTrackerEntry` + `autopilot.js` `jobContext` | fixed (`authoritative` submit row wins; the posting is passed with the handoff) |
| A results page whose cards no longer use LinkedIn's old classes reported **0 postings** — the list was on screen and completely unread | `lib/jobboards.js` (`jobsFromSearchDocument`, `searchProbe`) | fixed (known containers → one card per `/jobs/view/` link → title/company/location off the card's text lines; the probe's counts now explain a zero) |
| "Start auto-applying" opened a tab per saved posting (three LinkedIn pages at once) and left them all open, each with different filters | `background.js` (`ensureSearchTab`, `runPostingsSequentially`) + `lib/searchurl.js` | fixed (one configured search at page 1, then one posting tab at a time, closed after each; a posting already open is worked in place, not opened twice) |
| A late progress line from the employer tab the external apply opened replaced the run's summary with "step 3 …" | `popup/popup.js` (`summaryShown`) | fixed (live progress stops once the summary is on screen) |
| The run rebuilt the search from settings, throwing away the filter chips the user had picked (industries have no setting) | `background.js` (`ensureSearchTab`) | fixed (an open results page is adopted as-is; only its page offset is reset — settings build the page only when none is open) |
| Only the cards near the viewport were read, because LinkedIn virtualises its results list | `content/autopilot.js` (`expandJobs`) + `background.js` (`collectSearchMatches`) | fixed (the list is scrolled until the card count stops growing, then read) |
| A second run re-sent applications to postings already applied to; an external apply's tracker row carried the employer URL, so the posting was invisible to any "already applied" check | `background.js` (`collectSearchMatches`), `content/autopilot.js` (`jobUrl`), `lib/storage.js` (`addTrackerEntry`) | fixed (dedupe against tracker + job history, and the tracker row now stores the posting URL) |
| A run on 10 tabs said "9 failed" with no reason: discarded tabs, PDFs and store pages were queued and then failed injection | `background.js` (`isScriptableUrl`, `ensureContentInTab`, `injectionAdvice`) + console `renderRunReport` | fixed (unscriptable tabs are skips with a reason, and the console lists every tab's reason instead of a bare count) |
| **A run clicked the posting's own buttons.** `findByText` returned the first element whose label merely *contained* a hint, across the whole page, in document order — so on a LinkedIn posting the header's "Review your profile" matched "review", and Save / Follow / Message / Show more / a "Next page" link were all clickable. It also kept clicking page controls after an Apply that opened no form | `content/autopilot.js` (`findByText`, `isUsableControl`, `activeScope`, `runApplyLoop`) | fixed (search is scoped to an open dialog; a candidate must be visible, enabled, not site chrome, not a known non-action, and not already clicked with the same label — LinkedIn's single footer button changes label, so label-aware, not element-only; a page with no form stops instead of clicking its furniture; the stop is named). `tools/e2e-search-apply.js` asserts zero clicks on the fixture's decoys |
| **Answers typed in a row were lost.** One `pendingCaptureEl` slot and one timer meant tabbing First name → Email → Phone kept replacing the pending field, and a 300 ms *global* `lastLearned` throttle dropped whichever capture came second — only the last answer was ever remembered | `content/content.js` (`scheduleCapture`, `doCapture`, pagehide flush) | fixed (a timer per field, every pending field flushed on unload, and only an identical label+value saved moments ago is skipped) |
| **Two saves at the same moment lost one.** Every list write is read-modify-write; overlapping answer saves (capture + prefilled + AI + unload flush) read the same list and each wrote its own copy back | `lib/storage.js` (`serialized`, `SERIALIZED_WRITERS`) | fixed (all list writers chained — the same guarantee `appendRunStep` already had) |
| **A failed write vanished silently.** `set()` ended in `.catch(() => {})`, so a quota overflow (resume file + 3000 answers + logs near the 10 MB default), a serialisation error or "extension context invalidated" lost data with no trace | `lib/storage.js` (`set`, `getStorageHealth`), `manifest.json` | fixed (`set` reports success/failure, the last 20 failures are kept and warned; `unlimitedStorage` added) |
| **The same question sat in the memory twice with different answers.** The memory keyed on (question + value), so "Notice period?" had "1 month" and "2 months" rows and the fill took whichever sorted first | `lib/storage.js` (`saveMemoryEntry`, `pruneMemoryDuplicates`) | fixed (one row per normalised question; a new value replaces it and the old one moves to `previousValues`; start-up pass merges rows an older build stored) |
| **An on-load fill changed the search.** On a results page the fill pass could tick "Easy Apply", change the date window or type in the keyword box — silently replacing the search the user picked | `content/content.js` (`isResultsListPage` → `blockedHere`) | fixed (a results list is read-only: fill/answer/learn all refuse with a named reason; also denied as clickable controls in autopilot). Pinned by `tools/e2e-search-apply.js` §2a |
| **The browser's extension Errors panel filled with normal fill notes.** `JafLog.skip` wrote to `console.warn`, and warnings are exactly what that panel collects, so "already filled", "pass-2 filled 0", the checkbox and picker skips buried the real failures (user screenshot of a full Errors list). One message also carried its own `[JAF]` prefix on top of the logger's | `lib/jaflog.js` (`CONSOLE_FN`), `content/content.js` (`jafLog` fallback), `content/detector.js` (picker message) | fixed (`skip` → `console.debug`; still stored as `skip`, so Settings → Logs keeps every reason; only real failures stay warn/error and in the Errors tab) |
| **A site search box was filled with the CV, and the filter rail was considered.** The fill pass answered a page's "Search" box / typeahead with the CV's location and then failed on the suggestion list, and it evaluated the filter checkboxes ("7k", "Filter by Jobs") | `content/detector.js` (`isSiteSearchControl` → kind `search`), `content/content.js` (fill/AI/learn refuse it, `counts()` keeps it out of "unknown") | fixed (type=search, `role=searchbox`, a search form, or a name/id/placeholder containing search/query/keyword/filter/sort/typeahead marks the control; a bare "Search"/"Filter by…" label also counts, a full question does not. `isResultsListPage()` only knows recognised result pages; this rule is about the control) |
| **"Dubai" and "Abu Dhabi" were the same answer.** Both sat in the UAE alias group, so a City dropdown could select the wrong city (one log shows the picker refusing `Abu Dhabi, UAE`, another would have silently picked Dubai) | `content/detector.js` (`SYNONYMS`, `CITY_ALIASES` in `matchesOption`) | fixed (two different cities never match; a city still resolves a Country select, because the country is what that field asks for) |
| **Every date field threw instead of filling.** `fillDateElement` declared `const filledOk` *inside* the `try` and returned it after the `finally`, so the return was a `ReferenceError` ("filledOk is not defined") — logged as `[autopilot] Fill failed: filledOk is not defined`, and that fill pass stopped. Masked date inputs (Oracle HCM, ATS "Date available") never filled. Found by `tools/live-test.js` on a live BambooHR form | `content/detector.js` (`fillDateElement`) + `test/detector.test.js` | fixed (`let filledOk = false` before the try); the new test runs the function against a stub element, so a block-scoped return fails the suite |
| **"Desired Pay" stayed blank with no model running** even though the CV holds the salary expectation: the keyword list had `desired salary` but not BambooHR's `desired pay`. With AI off, nothing else could answer it | `lib/schema.js` (`salaryExpectation` keywords) | fixed (`desired pay`, `expected pay`, `pay expectation`, `desired rate`, `expected rate`); proven live — the field now fills `20,000 AED` |
| **Two similar questions shared one answer.** Memory reuse matched on label similarity (0.5+), so "…with java" inherited the Python answer and "salary expectation" was offered the *current* salary. Also, a field the CV cannot cover had no way to be answered without a model | `lib/schema.js` (`sameQuestionLabel`, `bestMemoryFor`), `content/widget.js` (Answer), `content/content.js` (`teachField`, `teach-one`) | fixed (distinctive-word comparison; the widget's in-place **Answer** fills the field and stores the answer under that exact question). Proven live: teaching a row stored `source: 'user'` memory and filled the field |
| **A honeypot was offered an answer.** BambooHR's "Please leave this field blank" (`nickname_hp…`) appeared in the widget as a normal row, so the fill pass or the new Answer button could type into a bot trap — an ATS discards such applications as automated | `content/detector.js` (`isHoneypot`, used by `collectCandidates`) + `test/detector.test.js` | fixed (label/name patterns + hidden/off-screen controls are never collected); the live row count dropped 17 → 15 with the trap gone |
| **The live-site harness inspected the wrong frame and judged the widget too early.** It took the first CDP target matching the host (a stepped ATS page starts with ~1 input), and checked `#jaf-root` before any step had fillable rows, so a healthy run printed "widget did not inject" and exited 1 — while the widget was mounted with 17 rows | `tools/live-test.js` | fixed (picks the frame with the widget / most inputs, re-picks while it renders, reads the widget again *after* the run, and passes when the page was actually worked or the run stopped at the review screen) |
| **Every input in a form section got the section's heading as its label.** In an "Experience (+ Add)" block the detector returned the group heading (`Experience (Optional)` / the page's `Details` / `Profile` H3) as the label of each row input, so `Company` was answered with the whole employment history — which does not fit a one-line box, so the row stayed empty. `edu_school`/`exp_company`/`exp_title` were affected | `content/detector.js` (`computeLabelFor` → `isSectionHeading`, used in the heading, child-label and previous-sibling branches) | fixed (a heading-shaped label inside a wrapper with more than one control names the group, not the field, so the input's own placeholder/name is used: `School name`, `Degree`, `Company`, `Job title`). `e2e-field-matrix.js` proves it — the matrix went from 100/102 to 102/102 and the fixture's fill count rose 12 → 22 |
| **A failed save was only visible in a console nobody opens.** `set()` reported failures and the worker kept a list, but no surface read it; a content script's report died with its tab | `lib/storage.js` (`reportWriteFailure`), `background.js` (`storage-write-failed`, `storage-health`, session mirror), `options/options.html` + `.js` (Data → Storage health), `popup` (`#storage-warning`) | fixed (page failures message the worker, the worker merges + mirrors to `storage.session` so an MV3 restart does not lose them, Settings → Data lists every failure with its time and the bytes stored, and the popup shows a red line the first time the user opens it) |
| **Pages refreshed on their own.** Reading tabs (or any run) `tabs.reload()`-ed every tab the browser had discarded — LinkedIn, Indeed and anything else in the background. A run also `tabs.update()`-ed the user's own results page back to page 1. And a desktop-console command was remembered only in the worker, so every MV3 restart re-ran the whole auto-apply (tabs opening, search page resetting) | `background.js` (`ensureContentInTab`, `ensureSearchTab`, `bridgePollCommands`) | fixed (a discarded tab is a named skip; page 1 of a deeper search opens in a new background tab, the user's page is never touched; the handled command id is persisted and a command older than 15 min is ignored). `test/one-page-run.test.js` asserts no reloads/navigations, including after a worker restart |

| **The console's page test said "0 fields" on a full application form.** `probe-fields` was answered by *any* frame, and `background.js` asked without `frameId`, so on a live Greenhouse form the reCAPTCHA iframe's empty report arrived first (12 inputs on the page, 0 rows reported). The page now only answers from the top frame and the worker targets `frameId: 0` | `content/content.js` (`probe-fields`), `background.js` (`probeTabFields`) | fixed (live-verified: the same page went from a 0-row report to 11 rows) |
| **One question listed twice on Greenhouse's new job-boards.** A react-select renders the real picker plus a bare proxy input (no id, name, label or value) beside it, so `Country` / `Location (City)` each appeared as two rows — and a fill could type into the proxy, which the picker never reads. The picker row is kept, the proxy skipped | `content/detector.js` (`isPickerProxy`) | fixed (live: 12 rows → 11) |
| **Answers that were never answers.** A live Greenhouse fill left four memory rows, three of them junk: `C:\fakepath\…Resume.pdf` for "Attach", `ar_AE` for the site's "Select language" switcher, and the same `Website` value saved nine times because merely tabbing through a page-filled field counted as an edit | `content/content.js` (`scheduleCapture` file inputs, `doCapture` + `learnPrefilled` guards, `valueAtFocus`), `content/detector.js` (`isLocaleSelector`) | fixed (live-verified: after a fill the memory holds only the two real answers) |
| **A numbered question was a different question.** Forms prefix numbering ("2. Notice period", "Q3: …"); the number counted as a distinctive word, so the same question on another site never reused the saved answer. Only a *leading* marker is dropped — a label that is only a marker keeps it | `lib/schema.js` (`questionTokens`, `questionKey`), `lib/storage.js` (`memoryKey`) | fixed |
| **Only board URLs were recognised, and one resume had to serve every job.** A careers page on an unknown host was "not a job", so autopilot refused it, and the AI had no posting context — every answer came from the CV alone. Multiple CVs by field were impossible | `lib/jobcontext.js` (new), `lib/prompt.js`, `content/content.js` (`refreshJobContext`), `content/autopilot.js` (`keywordJob`, `pageKind`, `jobPageEvidence`, `readJob`), `lib/storage.js` (`cvVariants`), `options/options.html/.js/.css` | fixed (keyword signals — job description, responsibilities, requirements, Apply now, hiring wording, years of experience — plus JSON-LD and the URL decide a posting on any host; the chosen job's title/company/description go into every AI prompt; `profile.cvVariants` holds one CV per category and `chooseProfile` attaches the best match, main resume as fallback. `test/jobcontext.test.js` pins recognition, category choice, keyword-only CVs and the DOM reader; the real-browser suite still passes) |
| **Every page on a job site was a job, and most postings were not.** A live run over all 81 open Opera GX tabs called a LinkedIn feed post, Indeed's sign-in page and a dubizzle ad list postings (the board check treated the always-returned GENERIC adapter as "a known board"); at the same time job lists such as jobxdubai and Talentmate were missed because only the one block picked as the description was read | `lib/jobcontext.js` (`extractJobFromDocument`, `POSTING_PARTS_RE`), `test/jobcontext.test.js` | fixed (a known host counts only on a listing/application address; the whole page body counts as evidence only when it names posting parts such as "Job description" or "Responsibilities", so a bank credit-card page does not qualify; the run then found 19 postings and no readable job page was missed) |
| **Greenhouse's react-select Country and Location never filled.** The menu did not open: the open path dispatched its mousedown on the inner `.select__input`, and react-select ignores a mousedown whose target is an input. The control lookup also asked for `-control`, which never matches `.select__control` (underscores). A good pick was then called a miss, because react-select clears that input after a pick and shows the choice in `.select__single-value`, while the read-back looked only at `input.value` | `content/detector.js` (`pickerControl`, `pickerChosenText`, `openPickerControl`, `openPickerAlt`, `comboboxText`, the async fill), `test/detector.test.js` | fixed (proven by the new `demo/fixtures/form-react-select.html` in the field matrix: both the plain and the async picker fill and read back) |

Known limits (deliberate, not bugs): matching is deterministic (title families +
CV keywords, no LLM), so a creatively-worded title can be skipped — the popup
lists every skip with its score and reason, and Settings → Autopilot has extra
keywords / min score; LinkedIn's Easy Apply quota and screening questions are
still the site's rules (a step it cannot answer stops the run with a named
reason); and an external apply that demands an account sign-in is refused at the
login wall. A site that navigates the *same* tab onto the employer form (instead
of opening a tab) restarts the page and ends that run — open the posting again
and autopilot classifies the form and fills it. Cross-origin iframes are only reachable
through the frame bridge, so autopilot reports when a control is out of reach;
sign-in walls are refused by autopilot and signed into on request from the vault
(an extension cannot read Opera's/Chrome's own saved passwords — no such API
exists); CAPTCHAs and email/SMS verification cannot be solved or read; and
`full` autonomy still refuses nothing but the safety rules in the table above.

## Gotchas

* **The console's "Live run" panel is fed by `runSteps`.** The browser owns that
  log (`lib/storage.js` → `appendRunStep`, cap 400) and `exportAll()` ships it
  with every bundle under an export-only key, so importing a bundle never
  overwrites the steps of the run in progress. `background.js`
  `scheduleBridgePush()` is *throttled* (800 ms settle, 2.5 s floor): a plain
  debounce was reset by each step and the console sat on stale text. The console
  stores `runSteps` as a peer key (`desktop/main.js` `SNAPSHOT_KEYS`), exposes it
  as `steps`/`stepsAt` from `console:bundle`, and `renderer/app.js`
  `liveTick()` re-renders `#live-steps` every 2 s — a run counts as live while
  its last step is < 90 s old. Don't rebuild the whole dashboard on that tick:
  it would fight the filter box. `desktop/tools/verify-ui.js` covers it,
  including a step pushed while the window is open.
* **"Never run on these sites" means never.** `settings.blockedSites` (Settings →
  Autofill, one host per line; the popup's "Don't run on this site" adds the
  current host) is checked by `blockedHere()` in `content/content.js`, which
  gates **every** action a page can trigger: `scan`/widget render, `fillAll`,
  `answerQuestions`, `askVisionAssist` and `learnAll`, plus the run preflight in
  `content/autopilot.js` (before the AI preflight, so a blocked page costs no
  model call) and both background gates (`autopilot.start`, the search-apply
  queue). Adding a new content-script action means adding it to `blockedHere()`'s
  reach — the popup passes messages straight to the page, so a missing check
  silently runs the extension where the user said not to. `e2e-field-matrix.js`
  proves it: with `127.0.0.1` blocked, Fill returns 0 filled, the AI pass returns
  `error: 'blocked'`, learning returns 0, the page stays empty and the widget is
  removed. The gates are now asserted **by name** in `scripts/check.js`
  ("restriction audit"), so a future action that forgets one fails `npm run
  verify` with the file and the fix instead of shipping quietly.
* **Automatic work happens only on a job page.** `autofill.jobPagesOnly`
  (default **true**, Settings → Autofill) makes `content/content.js` idle — no
  observer, no scan, no widget, no on-load fill — unless `jobPageHere()` says
  yes: `JobContextLib.isJobPlaceUrl()` (a known board on a posting, application
  or results address — a LinkedIn *feed* post is not one) or the page reads like
  a posting (`extractJobFromDocument`). Before this, the on-load pass filled the
  first input it found on **any** site, so a webmail subject line or a news
  comment box got the CV. `activeHere()` is the gate: an explicit press (popup
  Fill / AI / Learn, the ⚡ toggle) sets `userAskedHere`, so a request still works
  on any page that is not blocked — that is opt-in, not a guess. Do not bypass
  `activeHere()` in a new automatic pass; a page that is not a job page must stay
  untouched, and the popup says so instead of silently doing nothing.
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
  `test/autopilot.test.js` guards this — keep those assertions intact. The
  search driver does not bypass it: it chooses `full` only when the popup's
  "Submit matched applications" box is on, and a submit is recorded only after
  the site confirms it.
* **A search run opens ONE page, page 1, and works it job by job.**
  `startAutoApplying` builds the configured search (`autopilot.search.*` →
  `lib/searchurl.js`), opens or reuses exactly one results tab on page 1, and
  then opens each match in its own tab, runs autopilot there and closes that tab
  again before the next one — a posting that stopped for the user's own Submit is
  kept open. It never opens the three saved job pages the older flow did;
  `autopilot.search.openSearchPage: false` restores that flow (the E2E suites pin
  it, so don't flip the default without updating them). A posting that is
  already open — left from a run that stopped for the user's Submit, or the
  user's own tab — is worked in place rather than opened a second time. An open
  results page (any board) is **adopted**: its own keywords and filter chips are
  kept, so Settings is a fallback, not an override. A list already on page 1 is
  used where it is; a deeper page is re-opened on page 1 **in a new background
  tab** — the extension never reloads or navigates the page the user is on. Before reading, the virtualised list is scrolled until the card count
  stops growing (`expand-jobs`), and postings already in the tracker/job history
  are skipped instead of applied to twice.
  `npm run e2e:one-page` proves all of this in a real browser against a local
  https://www.linkedin.com fixture.
* **A run report says which build produced it.** `startAutoApplying` returns
  `build` (manifest version) and the console's *Last run* header prints it; a
  browser still on the previous unpacked build answers without it and with the
  old all-tabs rows (SKIPPED rows for whatever was open — Google, Bayt, Indeed).
  That is a stale extension, not a regressed run: reload it from
  `extension/dist/extension` in `chrome://extensions` (Opera GX: `opera://extensions`)
  and the next report names the new version.
* **Every posting is registered; the user's decision outranks the score.**
  `collectSearchMatches` stores every card it reads (matched or not) with its
  score, reason and description, and `saveJob` never overwrites `decision` or
  downgrades an `applied` row. The popup's list marks a posting `prefer` or
  `reject`; `startPickedJobs` (`background.js`) applies only to the picks and
  passes `forced: true`, so the description gate can refresh a pick's score but
  never refuse it. Do not make the score reject a pick.
* **Never answer "0 years of experience".** `resolveProfileValue('yearsExperience')`
  floors the dated history but the floor of eight months is not zero — it
  returns at least `1` for any history the dates support, and `''` when there
  is none. `test/detector.test.js` pins both. The same reasoning applies to
  Yes/No groups: a whole number is not an option, so a group whose options are
  Yes/No is answered by `boolAnswerFor` (it compares the `N+ years` threshold
  against the real history) instead of being handed the number.
* **A multi-answer checkbox group fills only when its own label maps to a
  profile list** (`Skills`, `Languages`, `Certifications`). The options are
  ticked when their text appears in that saved list, so nothing is claimed the
  CV does not say; a free-text group heading ("Tools you have used") is left to
  the AI. `demo/fixtures/form-field-types.html` is the fixture that proves this
  (`<legend>Skills</legend>` + three boxes).
* **A field that already has a value is never overwritten — it is learned.**
  `shouldFill(el, overwrite)` only returns true for an existing value when that
  element is in `filledByUs`, i.e. **we** wrote it this page session. So
  `autofill.overwrite` means "refresh my own fills", and a pre-filled answer the
  user or the site put there is left alone. Before this, overwrite on replaced a
  real "2 months" notice period with the CV's "1 month" and the answer was gone
  before it could be learned. Everything already on the page is read into the
  answer memory by `learnPrefilled()` (before the fill, and before every
  autopilot step) — but never a secret, a consent box, the resume upload, a
  search/filter box or a paragraph. `demo/fixtures/form-field-types.html`
  (`ft_pre_np`, `ft_pre_licence`) and the matrix's `expectMemory` pin both halves.
  The placeholder check runs **before** the overwrite decision: a `<select>`
  sitting on "Please Select" (value `-1`) is still empty.
* **A section heading is not a label.** `<h3>Profile</h3><form>…`, `<label>Experience (+ Add)</label><input placeholder="Company">` — a heading-shaped label (`Experience`, `Education`, `Details`, `Personal information`…) inside a wrapper with more than one control describes the group. `computeLabelFor` skips it (heading, child-label and previous-sibling branches alike) and falls through to the input's placeholder/name. Missing one branch is enough to break the whole rule: the previous-sibling fallback ("short text, no controls → label") caught `Profile` after the other two were fixed. `e2e-field-matrix.js`'s *Profile & Details* fixture (rows hidden until its own "+ Add" is clicked) pins it: `School name`, `Degree`, `Company`, `Job title` must resolve to the CV, not to the heading's whole history.
* **A failed write is a user-facing event.** `StorageLib.set()` returns `false` and records the failure; a page/content script also messages the worker (`storage-write-failed`), which merges it into one list (mirrored to `storage.session`, because the worker is torn down and `storage.local` may be the thing that is full). Settings → Data renders it (`storage-health`), and the popup shows `#storage-warning`. Adding a new write path does not need to do anything — go through `StorageLib` and the reporting follows — but do not swallow a `false` from `set()` in new UI code.
* **A similar question is not the same question.** `SchemaLib.sameQuestionLabel`
  compares the *distinctive* words of two labels (filler such as "what", "your",
  "do", "previously" is ignored) and both the field matcher and `bestMemoryFor`
  refuse an answer unless they match. Before this, "years of experience with
  java" reused the Python answer (0.6 similar), and a salary-expectation field
  was offered the *current* salary answer. When the subject differs, the field is
  left for the user — the widget's **Answer** button teaches it in place
  (`content.js` `teachField`: fills the field and saves under its own labelKey).
  Do not loosen this back into plain similarity.
* **Never fill a bot trap.** `detector.js` `isHoneypot` drops any control the
  page wants left alone: a label/placeholder/name like "leave this field
  blank", `nickname_hp…`, `honeypot`, `antibot`, an `aria-hidden="true"`
  control, or a hidden/off-screen one. Filling a honeypot makes an ATS discard
  the application as automated — this was found live on BambooHR, where the
  trap was offered an Answer button. Anything that collects fields must keep
  calling it.
* **A junk question is a junk row.** `SchemaLib.junkLabelReason` refuses a
  *label* of `asdfgh`, `diididi` or `test` (single-token shape rules only, so a
  real sentence is never refused), and `saveMemoryEntry`, the capture path, the
  manual Learn and the widget's Answer all check it as well as the value. The
  clean-up pass drops a row when either side is junk. Do not judge a label with
  the answer rule directly: the multi-word checks (a repeated word, few distinct
  letters) would refuse an odd but real question.
* **A value typed into a field is not an answer until it passes the junk rule.**
  `SchemaLib.junkAnswerReason` refuses repeated letters (`diididi`), a keyboard
  run (`asdfgh`), placeholder text (`test`, `qwerty`), an AI refusal and anything
  over 300 characters. It never judges a value that holds a digit or `@ . / : \`
  (dates, salaries, emails, links, phones) and never a value under four letters
  (`Yes`, `UAE`, `Sr`), so real answers survive — `test/answer-quality.test.js`
  pins both lists. `saveMemoryEntry` refuses junk itself, so every writer is
  covered; `doCapture`, `learnField` and `teachField` also log the reason to
  Settings → Logs and say so in a toast. Do not remove the check to "let the
  user type what they like": one live session left `diididi` as the answer to
  "Notice period" and it was filled into real forms.
* **One question, one answer.** `saveMemoryEntry` keys on the normalised
  question, not on (question + value): a changed answer *replaces* the stored one
  and the old value goes into `previousValues` (last five). Two rows for one
  question used to compete and the fill took whichever sorted first.
  `pruneMemoryDuplicates()` (run from the worker on startup/install) merges rows
  an older build already wrote. If you ever need per-site answers, add a site
  key to the entry — do not bring the duplicate rows back.
* **A tab can become a job page without a reload.** LinkedIn's two-pane jobs view
  swaps the address to `/jobs/view/<id>` by client-side routing and draws the
  posting, and its Easy Apply modal, beside the list. `init()` used to decide
  once, then stay idle for the life of the tab: no observer, no scan, 0 fields
  in the popup, and "Nothing to learn" over a filled form. `watchUrlChanges`
  (wrapped `pushState`/`replaceState`, `popstate`, `hashchange` and a 1.5 s
  poll) now calls `startWatching()` when the tab becomes a job page and
  `stopWatching()` when it leaves one. Do not move that back into `init()`.
* **A form marker is not part of the question.** LinkedIn puts a
  screen-reader-only "Required" inside the same `<label>`, so a question read
  `"Whats your Notice Period (in Weeks)? Required"`. `DetectorLib.cleanLabelText`
  (`content/detector.js`) flattens the whitespace and drops a trailing
  required/optional marker; it runs in `getLabelFor` and in the radio and
  checkbox group label readers. Every label therefore matches the memory.
* **A `<select>` value is not its answer.** LinkedIn's Easy Apply dropdowns use
  `value="urn:li:fsd_formElementOption:1"` for the visible "Yes", so learning
  saved that id. `capturedValue` (and `learnField`) now read the selected
  option's text, and the fill path matches option text as well as value.
* **A toast lives inside `#jaf-root`.** Every style in `content/widget.css` is
  scoped to `#jaf-root .jaf-…`, and `WidgetLib.toast` used to append its node to
  `<html>` — outside the widget — so toasts had no styles at all and only showed
  as a bare line at the end of the document. A real-browser run proved it: the
  refusal "Not saved — \"diididi\"…" was found in the DOM but invisible on the
  page. `toast()` now appends to `#jaf-root` (body as the fallback) — check it in
  a screenshot after changing it, not just with `querySelector`.

* **A skip is not an error.** `JafLog.skip` exists for "why nothing happened" and goes to `console.debug`, because the browser's extension Errors panel lists warnings/errors and a page produces dozens of skips. Only `error` (and `JafLog.fail`, which also files a structured entry) belongs in that panel. If you add a log line that describes normal behaviour, it is a skip.
* **A results list is read-only.** `isResultsListPage()` (content.js) feeds
  `blockedHere()`, so on LinkedIn/Indeed results pages fill, AI answers, learning
  and the widget all refuse with a named reason: the filter rail (Easy Apply,
  date window, experience level, sort order, keyword box) *is* the user's search,
  and changing it silently replaces what they asked for. The extension may read
  the list, scroll it (`expand-jobs`) and open postings — never edit it. Autopilot
  also refuses every filter/sort control by label (`NEVER_CONTROL_RE`). Filters
  belong in `autopilot.search.*` (a URL), which is the "unless instructed" path.
  A company page or an ATS job list is not a recognised results page, so the same
  rule is applied to the **control**: `isSiteSearchControl()` marks a search box /
  typeahead / filter / sort as kind `search`, and fill, AI answering and learning
  all refuse that kind. Do not remove that kind — it is what stopped the CV being
  typed into a site's search box.
* **Which controls may be clicked is four checks, not one.** `isUsableControl`
  wants visible + enabled, a label that is not in `NEVER_CONTROL_RE`, no
  pagination wording for the `next` role, not the site's chrome
  (`nav/header/[role=navigation]` — a dialog's footer is fine), and not already
  clicked *with the same label* (LinkedIn's Easy Apply footer is one button whose
  label changes, so element identity alone would block step 2). Control searches
  run inside the open dialog (`activeScope`) whenever one is open. Keep all of
  this — it is the "it presses random buttons" fix.
* **Run steps are persisted, not just broadcast.** Every `autopilot-progress`
  the worker receives (and every queue slot it opens) is written to the
  `runSteps` store (`storage.js` `appendRunStep`, capped at 400) *before* it is
  broadcast, and the popup's Progress tab renders from that store. The live feed
  alone died with the popup, so a user who opened the tab after a run saw
  "Nothing yet" — that is the bug this fixes. Never render progress from the
  in-page event only; read `getRunSteps()`.
* **The AI is preflighted and its result is a step.** With `answerQuestions` on,
  `autopilot.start` sends `llm.test` once before filling and pushes either
  `AI ready — <model> is answering` or `AI is configured but not answering: …`,
  then reports each step's real outcome (`AI answered N question(s)` / `AI
  answered none — N had no confident answer` / `AI did not answer: <reason>`).
  Before this, a run that filled 0 printed nothing, so "no model", "endpoint
  down" and "nothing to add" looked identical. The run never blocks on the
  check. `tools/e2e-ai-test.js` is the pipeline proof (mock OpenAI-compatible
  server: open questions, consent, multi-select group, radios, dropdown, number).
* **Sync is automatic out of the browser, deliberate into it.** The CV and every
  learned answer are pushed to the console on change (`background.js`
  `scheduleBridgePush`, debounced 1.2s, fail-soft when the console is closed), so
  nobody has to press "Push" in Settings. Pulling *from* the console is the
  dangerous direction — a stale console could revert the user's newest answers —
  so it only happens (a) when the popup opens and the profile has no name yet
  (nothing to lose), or (b) when the user presses **Sync CV & answers now** on
  the Progress tab. Do not make it a blind pull on every open.
* **The popup has three tabs; Advanced lives inside Apply.** `<nav class="views">`
  has `page` / `apply` / `progress`, and `switchView(name)` shows `#view-<name>`.
  The old separate `advanced` panel is now an `.adv-block` nested in
  `#view-apply` (its `adv-*` ids are unchanged), so anything driving it clicks
  `.view-btn[data-view="apply"]` — `tools/e2e-search-apply.js` does.
* **Advanced apply loosens exactly one rule.** `tabEligibility(tab, settings,
  { allowUnrecognized })` — reached only from `runAutopilotOnTabs` when the
  payload has BOTH `advanced: true` and an explicit `tabIds` list — lets a tab
  the user ticked run on a page no adapter recognises (a company's own ATS at
  `/opportunities/88213`). Blocked sites, system pages, PDFs and results lists
  are still refused, autopilot still classifies the page and refuses a
  non-listing/form, and the submit gate is untouched. Never make
  `allowUnrecognized` reachable without an explicit tab list.
* **The description gate reads the body, not the card.** A results card only
  carries a snippet, so before driving a posting `runPostingsSequentially` sends
  `read-job` to the tab it just opened and re-scores title + description; a body
  under 160 characters is treated as unreadable (a stub, a sign-in wall) and the
  list's verdict stands. A skipped posting lands in `descSkipped` (its own group
  in the popup), not in `results` — it did not fail, it was not the right job.
* **A results page is a queue, never an application.** `tabEligibility` rejects
  it by name (`search-page`) and `autopilot.start` refuses with a pointer to
  "Apply to matching jobs". The driver reads the cards, scores them against the
  saved CV (`lib/matching.js`), then opens each match as its own tab so the
  normal apply loop runs there.
* **Every runtime file is load-bearing.** A lib that `background.js` imports but
  `scripts/build.js` does not copy is not a warning — `importScripts` throws, the
  worker never registers, and the extension silently does nothing. `npm run
  check` now verifies importScripts + manifest + page scripts against the build
  list; keep it green.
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
* **One profile, one browser.** Chromium gives every profile its own tabs,
  cookies and extensions. Scanning in `extension/opera-gx-profile/` therefore
  finds none of the user's real tabs and stops at every sign-in wall — this is
  the "it opens GX but never scans or applies" report, and it is a launcher
  problem, not an engine problem. `scripts/open-gx.js --my-profile`
  (`npm run gx:mine`) loads into the user's own profile instead: no
  `--user-data-dir`, no `--extensions-dir`, and never
  `--disable-extensions-except` (that would switch off their other extensions).
* **A running browser swallows extension flags.** `opera.exe --load-extension`
  against a profile that is already open just hands the window to the running
  process, so nothing is loaded. The launcher detects `opera.exe` and refuses
  (exit 2) unless `--restart` was passed; do not "fix" that by launching
  anyway — a window with no extension is exactly the bug being reported.  * **The launcher proves the load *and the version*, it doesn't assume it.**
  After launch it reads the CDP port, opens
  `chrome-extension://<id>/popup/popup.html` in a background tab and checks
  `chrome.runtime.id` **and** `chrome.runtime.getManifest().version` against the
  build on disk — an older copy still installed in the profile has the same id,
  and would run old code while the console shows the new build. The id is computed from the build path
  (`unpackedId`) so the check does not install anything to verify. A failed
  check exits non-zero with the reason (usually Opera blocking sideloads).
  `--load-extension` lasts for the session only; permanent install is the
  one-time *Load unpacked* in `chrome://extensions`.

## Release rule (mandatory)

`release.bat` in this folder runs these steps for you (`--help` lists the flags: `--yes`, `--build-only`, `--no-deploy`, `--check`).

The shippable artifact is the extension package plus the Electron console run from
source, so the packaging step here is the extension zip, not a Windows EXE.

1. **Version** - bump `version` in both `package.json` and `desktop/package.json`
   (`npm version patch --no-git-tag-version` in each) so the console and extension agree.
2. **Verify** - `npm run verify` (map:check, check, tests, build).
3. **Package** - `npm run package`.
4. **Push** - commit, then `git push origin main`.
