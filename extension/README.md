# ⚡ JobHunter — extension

> **Part of the merged [`JobHunter`](../README.md) project.** This folder is the
> browser extension half; the Electron console lives in [`../desktop`](../desktop),
> the generated file index in [`../CODE_MAP.md`](../CODE_MAP.md), and the setup
> that ties them together in the project README. The sections below document the
> fill engine itself.

Two free, 100%-local tools that fill in job applications for you:

1. **Browser extension** (the main tool) — detects form fields on any job site
   (Workday, Greenhouse, Lever, LinkedIn, Indeed…), fills them from your saved
   CV, **memorizes the answers you type** and reuses them, and answers tricky
   open questions with a **local AI** (LM Studio or Ollama). 100% local and free.
2. **Desktop app** (companion) — scans your whole screen with OCR, finds form
   fields visually, and fills them by clicking + pasting.

No accounts. No cloud. No data leaves your computer (except requests to your
own local AI server).

---

## What it does

| Feature | Where |
|---|---|
| Auto-fills name, email, phone, address, links, work eligibility, salary, etc. | Extension — on page load or via the ⚡ button |
| Memorizes every answer you type while it's on, and auto-reuses them next time the same question appears | Extension — "Q&A Memory" tab |
| **Application tracker** — every application you fill is logged automatically; edit status (applied → interview → offer) and export to CSV | Extension — "Tracker" tab |
| **Resume upload** — save your resume text once; "paste your resume" boxes get filled automatically and the AI answers get your full CV context | Extension — "Resume" tab |
| Rewrite any remembered answer with the local AI (grounded in your CV/resume), or export your whole answer library to CSV | Extension — "Q&A Memory" tab |
| Answers open questions ("Why do you want to work here?", "Tell us about yourself"…) from your CV using a free local AI | Extension + Desktop app |
| Safe: never touches passwords, SSNs, credit cards, or agreement checkboxes | Built-in |
| Fills forms inside **iframes** — including cross-origin frames on Workday-style sites | Built-in (frame bridge) |
| Reads labels from page structure when there's no `<label>`: table cells, bare spans, section headings | Built-in |
| Screen-wide field detection for non-web apps | Desktop app (OCR) |

---

## 1) Browser extension — install

1. Download this project and open `chrome://extensions` (Chrome/Edge) or `about:debugging#/runtime/this-firefox` (Firefox).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the project folder (the one containing `manifest.json`).
4. Pin the ⚡ JobHunter icon for easy access.

> **Firefox note:** everything works, but for best results use Chrome/Edge — some
> ATS sites have browser-specific quirks.

### First run

1. Open the extension **settings** (right-click the icon → Options, or the popup → *Open settings*).
2. Fill in **My CV** — this is the source of truth for autofill and AI answers. Add work experience and education; the AI uses them to write answers.
3. Set up your local AI (below).
4. Open [`demo/demo-form.html`](demo/demo-form.html) in a tab to try it out — it should auto-fill everything, and answer the open questions.

### The extension has a GUI and keeps running while it is loaded

The extension is not "run and exit" — it is a browser extension, so it lives in
the browser until you remove it.

- **GUI surfaces:**
  - **Toolbar popup** — click the ⚡ icon to open the popup with the detected-field
    counts and the *Autofill this page* / *✨ Answer questions with AI* buttons.
  - **Floating on-page widget** — when a form is detected, the ⚡ button appears
    on the page itself (bottom-right). Click it to see every detected field and
    fill or AI-answer them individually.
  - **Options page** — the full settings UI (CV, resume, memory, tracker, AI, autofill, data).
- **It keeps running as long as the extension exists in the browser.** While it is
  loaded, it watches the pages you visit and reacts to forms. You do **not** start
  it from a batch file for normal use — you load it once, and it stays active.

So the short version: once the extension is loaded in Chrome/Edge/Firefox, you can
leave it there. You only need to load it again if you remove it, disable it, or
switch browsers/profiles.

### Using it on real applications

- Fields are filled automatically when a form is detected (you can turn this off in **Autofill** settings). Filled fields flash green so you can review.
- The **⚡ floating button** (bottom-right of the page by default — **drag it anywhere** and it remembers the spot) opens a panel listing every detected field with its status: `CV` (will fill from profile), `Mem` (reusing a remembered answer), `Q` (open question), `?` (unknown).
  - **Fill matched fields** — fills everything mapped to your CV/memory.
  - **✨ Answer questions** — asks the local AI for every open question, one by one, using your CV as context. Answers you keep are also memorized.
  - **📥 Learn answers** — saves every answer currently typed in the form to memory in one click (works even with auto-learn off).
  - Per-field **Fill** / **✨** / **Learn** buttons fill, AI-answer, or memorize a single field.
- Every answer you *type* into a form is memorized automatically (when you leave the field, and on `change` for selects/radios; the last answer is flushed when you navigate away). Check the **Q&A Memory** tab to browse, edit, or delete what was learned. The popup also has a **📥 Learn my answers** button for the same one-click capture.
- **Iframes are supported.** Workday/GHG-style sites render the whole form in an iframe (often cross-origin). JobHunter injects into every frame: the ⚡ panel lists fields from all frames, **Fill**/**Learn**/**✨** reach into them, and each frame auto-fills itself on load.
- **Fields without `<label>` tags still fill.** Labels are read from the page structure: `<td>Phone</td><td><input>` table cells, bare `<span>Email</span><input>` siblings, and section headings inside the field's container (`<h3>Contact details</h3>…`).
- Resume/CV **file uploads** and **agreement checkboxes** are deliberately left for you.
- If a field is misidentified, just ignore it — nothing is submitted without your review.

---

---

## 2) AI setup

### Option A — OpenRouter (cloud models via API key)

Use OpenRouter to run top models (GPT-4o, Claude 3.5, Gemini, Llama 3) without running a local server on your computer:

1. Create an account at [openrouter.ai](https://openrouter.ai) and generate an API key at [openrouter.ai/keys](https://openrouter.ai/keys).
2. In JobHunter settings → **AI Settings**:
   - Provider: **OpenRouter** (the endpoint automatically fills to `https://openrouter.ai/api`).
   - Paste your **API key** (`sk-or-v1-...`).
   - Model: pick one (e.g. `openai/gpt-4o-mini`, `google/gemini-flash-1.5`, or free models like `meta-llama/llama-3.1-8b-instruct:free`).
3. Click **Test connection** to verify connectivity and view available models.
4. AI answers will automatically be grounded in your saved CV and full resume text!

### Option B — LM Studio (free local AI, has a GUI)

1. Install [LM Studio](https://lmstudio.ai/) (free).
2. Download a model from the **Discover** tab, e.g. a Qwen or Llama 3 7B-class model ("instruct" variants are best). For a weaker PC, a 3–4B model still works.
3. Go to the **Developer** tab → **Local Server** → click **Start Server** (defaults to port `1234`).
4. In JobHunter settings → **AI Settings**: provider *LM Studio / OpenAI-compatible*, endpoint `http://127.0.0.1:1234/v1`, model `local-model` (LM Studio ignores the name and serves the loaded model).
5. Click **Test connection** — you should see the loaded model listed.

### Option C — Ollama (command line)

```bash
# install from https://ollama.com, then:
ollama pull llama3.2        # or qwen2.5:7b, etc.
ollama serve                # runs on http://127.0.0.1:11434
```

In settings → **AI Settings**: provider *Ollama*, endpoint `http://127.0.0.1:11434`, model `llama3.2` (or whatever you pulled).

> Using a different port or a LAN server? Save it in settings and grant the
> requested access when the browser asks — or add the origin to
> `host_permissions` in `manifest.json` and reload the extension.

---

## 3) Desktop app (screen OCR)

Handy for native/desktop applications that aren't web pages. It works best on
**Windows** (auto-click + paste); on macOS/Linux it copies the value for you to
paste.

```bash
cd desktop-app
npm install
npm start
```

1. Click **📷 Scan my screen** — it OCRs your screen and lists recognized labels.
2. For each row: **Fill** clicks just right of the label text and pastes the value (make sure the target window isn't covered — tick *Hide window while filling*). If the click misses, press **Copy** and paste manually.
3. **✨ AI** answers open questions using your imported profile.
4. To share your data with the extension: extension settings → **Data** → *Export everything (.json)*, then in the desktop app → *Import from extension backup*.

OCR needs the tesseract language files; the first run downloads them (~5 MB).

---

## Privacy & safety

- Everything is stored locally: `chrome.storage.local` (extension) and a JSON file in the app's data folder (desktop).
- The only network calls are to **your** local AI server (LM Studio/Ollama on localhost). Nothing is sent anywhere else.
- Password, SSN, credit-card, and security-question fields are never filled or memorized.
- Agreement/"I agree"/certification checkboxes are never auto-checked — tick those yourself.
- Auto-fill can be disabled per-site from the widget's *"Don't run on this site"* link or the **Autofill** tab.

## How the field detection works

For every `input`, `textarea`, `select`, and radio group on the page — **including
fields hidden inside shadow roots** (custom ATS widgets) — the
extension extracts a label from `<label for>`, `aria-label`, placeholders,
`name`/`id`, fieldset legends, and nearby text, falling back to the shadow
host's attributes for widgets that put the label on the host. The label is scored against a
dictionary of ~35 known CV fields (plus standard `autocomplete` attributes).
If it doesn't match the CV, it's matched against your remembered Q&A history;
if it looks like a question ("why…?", "describe…"), it's offered to the local AI.
Values are written in a React-safe way (native value setter + input/change
events), so frameworks like React, Angular, and Vue pick the values up.

## Project layout

```
lib/            shared logic (schema, storage, prompts) — reused everywhere
content/        page scanner, filler, learning, floating widget
popup/          toolbar popup
options/        full settings GUI (CV, resume, memory, tracker, AI, autofill, data)
background.js   LLM proxy (LM Studio / Ollama), badge
demo/           demo job-application form for instant testing
desktop-app/    Electron + tesseract.js screen-OCR companion
test/           unit tests (npm test)
tools/          icon generator (npm run icons)
```

## Development

```bash
npm run check    # syntax-check every file + validate manifest/icons
npm test         # unit tests (node --test, no dependencies)
npm run build    # assemble a clean dist/extension folder
npm run package  # same + dist/jobhunter-<version>.zip
npm run icons    # regenerate PNG icons
node tools/e2e-test.js   # headless end-to-end test: loads the built extension in
                         # Chrome and verifies fill, learning, drag, structure
                         # labels, and iframe support (same- + cross-origin)
npm run e2e      # headless E2E: field-detection matrix + AI fill pipeline (Chrome)
npm run e2e:gx   # same suites, run against Opera GX specifically
```

The E2E suites (`npm run e2e` / `npm run e2e:gx`) build `dist\extension`, load it
unpacked into a throwaway browser profile, and verify:

- **Field-detection matrix** — every field type (text, email, tel, url, textarea,
  select, yes/no radios, multi-select checkboxes, native + masked dates, shadow-DOM
  widgets, SPA late-mounted fields) is detected and filled with the right value.
- **AI fill pipeline** — a mock OpenAI-compatible server answers open questions,
  consent + multi-select checkboxes, yes/no radios, dropdowns, and number inputs
  grounded in the saved CV.

To target Opera GX manually instead (or point at another browser), set `CHROME_PATH`:

```bash
CHROME_PATH="C:/Users/richa/AppData/Local/Programs/Opera GX/opera.exe" npm run e2e
```

### Build a clean extension package (Windows)

Double-click **`build.bat`** — it checks every file, runs the tests, and
assembles `dist\extension` containing **only** the files the browser needs
(no tests, demo, docs, or desktop app). Then:

1. Open `chrome://extensions` → enable **Developer mode**.
2. **Load unpacked** → select `dist\extension`.

```bat
build.bat          :: check + test + build
build.bat zip      :: also creates dist\jobhunter-<version>.zip
build.bat quick    :: skip tests
```

(The `dist/` folder is throwaway — rebuild it any time with `npm run build`.)

### Do you have to load the extension every time?

**No.**

- **Normal use (build.bat / `npm run build`):** load the extension once from
  `dist/extension`. After that it stays loaded in the browser. That load is
  one-time per browser profile, not per run. When you rebuild later, the browser
  does **not** auto-pick up the new files on its own — you reload the extension
  once in `chrome://extensions` when you want the updated version.
- **Development (dev.bat / `npm run dev`):** the extension is still loaded once.
  The difference is that the dev watcher rebuilds `dist/extension` on every save
  **and the loaded extension reloads itself**, then re-injects scripts into
  open tabs **without refreshing the page**, so filled form values stay.
  You do **not** manually reload in
  `chrome://extensions` after every change in dev mode.

Long story short:

- If you just want the extension available: load it once.
- If you want changes to appear without manual reloading while you develop:
  use the dev watcher (`dev.bat` / `npm run dev`). It keeps running as long as
  you leave that window open, and it keeps rebuilding + self-reloading the
  already-loaded extension.

### Live reload while developing

Run **`dev.bat`** (or `npm run dev`) once, load `dist\extension` in Chrome, and
leave the watcher running. Every time you save a source file it:

1. rebuilds `dist\extension` (~1s),
2. the extension **reloads itself** (it watches its own package folder),
3. open tabs **keep their current page** and get content scripts re-injected
   (no `location.reload`, so typed/filled fields are not wiped).

No manual "↻ Update" in chrome://extensions, no manual page refresh. Dev
builds are marked with a `.devreload` file; regular builds (`build.bat`,
`npm run build`) never activate the watcher, so it's inert in production.

### One-command dev setup (Windows, Opera GX)

**`run-everything.bat`** builds the extension and then launches Opera GX with its
own private dev profile. The batch file keeps this window open and starts the dev
watcher, so `dist\extension` is rebuilt on every save and the already-loaded
extension reloads itself.

```bat
run-everything.bat     :: check + test + build + launch Opera GX + start dev watcher
run-everything.bat quick   :: skip tests, then check + build + launch Opera GX + dev
```

First time in the Opera GX dev profile:

1. Open `opera://extensions` in that Opera GX window.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the project's `dist\extension` folder.
4. Pin the ⚡ JobHunter icon.

After that, leave both Opera GX and this batch window running while you work.
Edit a source file, the watcher rebuilds, and the loaded extension reloads itself.

When you are done, close this batch window (Ctrl+C). You can also close Opera GX.

This batch file has the Opera GX path hardcoded for the current machine:
`C:\Users\richa\AppData\Local\Programs\Opera GX\opera.exe`. If you reinstall
Opera GX somewhere else, edit `OPERA_CMD` near the top of `run-everything.bat`.

If you prefer not to auto-launch Opera GX, use `dev.bat` or `npm run dev`
instead and load `dist\extension` into your normal Opera GX profile manually.

## Known limitations

- Closed shadow roots can't be pierced by any extension (browser limitation) — the ⚡ panel shows what was detected; re-scan (↻) after a step loads.
- Multi-page applications: each new step is scanned automatically.
- CAPTCHAs, phone-verification, and file uploads are always manual.
- The desktop OCR is heuristic: labels are read with OCR and clicked right of the label text — verify each fill the first time.
