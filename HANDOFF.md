# Handoff

Context for continuing mask2ai on another machine or with another agent. Read this before touching anything.

## What mask2ai is

Personal-data masking for AI assistants. One detection core, `core/pii.js`, used by two integrations:

- **Claude Code plugin**: `hooks/hooks.json` registers `hooks/mask.js` for `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `MessageDisplay`, `SessionEnd`. Prompts with personal data are blocked and a masked copy is offered (Claude Code hooks cannot rewrite prompts). Tool output is masked via `updatedToolOutput`, tool input restored via `updatedInput`, replies restored on screen via `MessageDisplay`. Placeholder map is an append-only JSONL under `$CLAUDE_PLUGIN_DATA`, kept 30 days (not deleted at session end: the desktop app fires SessionEnd on pause and resumes later, which wiped maps and left placeholders unrestored in commands on 2026-09-30). On PreToolUse restore, `permissionDecision: allow` is passed through only when the session is already in bypassPermissions mode.
- **Chrome extension**: `manifest.json` at the repo root, scripts in `extension/`. Runs at `document_start` in the page's main world on claude.ai, chatgpt.com and chat.openai.com. Wraps `window.fetch`, rewrites chat request bodies (JSON, form-encoded, byte arrays, gzip-compressed byte arrays, claude.ai Connect-RPC protobuf), restores placeholders in rendered text with a `MutationObserver`.

claude.ai moved chat sending to Connect-RPC on 2026-10-15: `POST /claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/PerformAction`, `application/proto`, unary, `Uint8Array` body. The prompt is field 2.3, an attached text file is 2.15 (1 name, 2 size, 3 type, 4 text). `StreamTimeline` is `application/connect+proto` with a 5-byte envelope. `rewriteRpc` masks every string field schema-free (skipping whole UUIDs, which digit-heavy groups would otherwise turn into phone placeholders), handles gzip and JSON codecs, and throws on anything it cannot parse; `content.js` then rejects the fetch and shows a toast, for the old JSON chat path too. Captured bodies with fake data and zeroed ids are in `demo/claude-rpc.json`. claude.ai renders an echoed `__PII_X__` as bold `PII_X`, so the restore also matches the bare form. Map in `sessionStorage`.

Files: `core/zip.js` (dependency-free zip read/write with DecompressionStream) and `core/office.js` mask the XML text of docx/xlsx/pptx in place; `extension/files.js` applies that to `FormData` and `File` request bodies. `hooks/vision.swift` (PDFKit text, Vision OCR with word boxes, CoreGraphics redaction) is compiled by `hooks/mask.js` into `$CLAUDE_PLUGIN_DATA/vision`, in the background at `SessionStart` (only when `xcode-select -p` succeeds, otherwise `swiftc` opens a GUI dialog and the hook hangs) and on demand in `PreToolUse`. Without it the hook falls back to `pdftotext` for PDFs and `tesseract` plus ImageMagick (`magick` or `convert`) for images, both verified on Linux by `npm test` and `demo/prove.js`. PDFs and images are handled in `PreToolUse`: the file is converted (masked text of the requested `pages`, or redacted image) into `$CLAUDE_PLUGIN_DATA/reads/<session>/` and the Read is redirected with `updatedInput`, with `permissionDecision: \"allow\"` when the original file is inside the working directory, otherwise Claude Code prompts for the redirected path. When no converter is available, the conversion throws, the PDF has no text, or `pages` is out of range, the Read is denied (`permissionDecision: \"deny\"` with the reason) so the raw file never reaches the model. `hooks/hooks.json` gives `PreToolUse` 180 s and `UserPromptSubmit` 120 s because OCR and the first Swift compile exceed the 60 s default. Do not do this in `PostToolUse`: Claude Code attaches the original PDF as a `document` block next to the rewritten tool result, so the raw bytes still leave; `demo/prove.js` phase 3 asserts `JVBERi` is absent from the wire. Verified by `demo/prove.js` phases 3 and 4 and the docx upload capture in `demo/verify-web.js`, which posts to a local server from the claude.ai page and needs the `LocalNetworkAccessChecks` feature disabled in the test browser.

Configuration: `core/pii.js` exports `configure({disable, extra, allow})`; the hook loads `$MASK2AI_CONFIG`, `<cwd>/.mask2ai.json` or `~/.mask2ai/config.json`; the extension has `extension/options.html` (chrome.storage.sync) and `extension/bridge.js` (isolated world) which posts the config into the main world for `content.js`. `manifest.json` therefore declares the `storage` permission.

Placeholders are `__PII_<TYPE>_<6 hex of cyrb53(value)>__`, content-addressed so masking is deterministic and parallel-safe.

## Repositories

| Repo | Path | Purpose |
| --- | --- | --- |
| github.com/serkankorkut/mask2ai (public) | `~/repo/mask2ai` | plugin, extension, core, tests, demos, this file |
| github.com/serkankorkut/mask2ai.com (private) | `~/repo/mask2ai.com` | marketing site, Cloudflare Workers assets, `public/` |

Current version 0.7.1 in `manifest.json`, `.claude-plugin/plugin.json`, `package.json`. Keep the three in sync.

## Verify before claiming anything works

```
npm test                  # detection, restoration, request rewriting; runs in CI (.github/workflows/test.yml)
node demo/prove.js        # starts a fake Anthropic API, drives the real claude CLI, asserts only placeholders leave; PDF and image phases run on macOS, or on Linux with pdftotext, tesseract and ImageMagick
node demo/verify-web.js   # headless Chrome loads the extension on claude.ai and chatgpt.com, asserts masked bodies and DOM restore
```

Claude Code 2.1.296 appends a trailing `system` message to `messages`, so a fake API must find the last `user` message rather than the last message to see a `tool_result`; `prove.js` and `fake-api.js` both do.

`demo/verify-web.js` and `demo/chrome-open.js` need Google Chrome 137+ and use `--remote-debugging-pipe` with `Extensions.loadUnpacked`, because `--load-extension` no longer works in branded Chrome. Cloudflare challenges headless Chrome on chatgpt.com; recordings use a visible window.

## Demos

- `demo/claude-code.gif`: the real Claude Code TUI driven by `expect` (`demo/claude-code.exp`) against `demo/fake-api.js` on port 8790, recorded with asciinema and rendered with agg. Use `ANTHROPIC_AUTH_TOKEN`, not `ANTHROPIC_API_KEY`, or Claude Code shows a confirmation dialog and remembers a rejected key. Submit with the CSI-u Enter sequence `\033[13;1u`; a plain carriage return is inserted as a newline. Keep draining output during pauses (`expect_background` plus `vwait`) or the recording collapses into a few frames.
- `demo/chatgpt-web.gif`: a real anonymous chatgpt.com chat in a visible Chrome with the extension, `node demo/chrome-open.js https://chatgpt.com/` then `node demo/record-live.js chatgpt.com "<message>" demo/chatgpt-web.gif`. Captions are injected by the recorder and must carry `data-mask2ai` so the extension does not restore placeholders inside them.
- Demo data is Jane Doe and John Doe with repetitive numbers (`demo/customers.csv`). `11111111110` and `22222222220` pass the TC checksum.

## Conventions the owner insists on

See `AGENTS.md` for the release words `DEPLOY ET` and `SYNC ET`.

- Never list a feature or environment that is not verified. The site and README name exactly three: Claude Code CLI, claude.ai in Chrome, ChatGPT web in Chrome.
- No code comments unless unavoidable; no trailing whitespace; no newline at end of file.
- Commit only when asked. Deploy the site only after the owner writes `DEPLOY ET` in capitals.
- Commit messages: short, plain, `type: Capitalised summary`. No AI attribution lines.

## Site

`~/repo/mask2ai.com` mirrors the tokenmeter-site structure: `src/layout.html`, `src/pages/{index,install,docs,privacy,404}.html`, `src/static/` (style, script, logo SVGs, GIFs, OG image, llms.txt, robots, Search Console and IndexNow files), `src/logo.svg` and `src/mark.svg` with CSS-variable colours. `node build.mjs` generates `public/` (git-ignored) with JSON-LD, sitemap and robots; the version comes from `../mask2ai/package.json`, so keep both repos side by side or set `MASK2AI_VERSION`. `npm run dev`, `npm run deploy`, `npm run indexnow`. Custom domains mask2ai.com and www.mask2ai.com. Refresh the GIFs in `src/static/` when the recordings change. Section titles start with a capital letter; the owner asked for that explicitly.

## Chrome Web Store

Published 2026-10-04 at https://chromewebstore.google.com/detail/lohmecihoickmpmnkocgdchahlhjiejb, item ID in `store/id.txt`, which the site build reads for the store badge. The store copy is updated by uploading the zip in the developer console (owner only), so it can lag the repo version. `scripts/pack-extension.sh` builds `dist/mask2ai-extension-<version>.zip` with only the extension files; `store/listing.md` has the listing text, permissions justification, privacy answers and steps. The owner must create the developer account, upload the zip and a 1280×800 screenshot showing the toast, and submit. The privacy policy URL is https://mask2ai.com/privacy/.

## Brand

Logo from the owner's Claude Design export: document → mask → robot mark, plus the mask alone as the app icon. Ink `#171a21`, accent `#7c3aed` (light) and `#a78bfa` (dark), paper `#f6f5f1`. Sources in `brand/`; extension icons in `extension/icons/` are rendered from `brand/icon.svg` with headless Chrome screenshots at 16, 32, 48 and 128 px. The brief that produced it is `brand/logo-brief.md` in the site repo.

Pasted images: the desktop app writes them to `<scratchpad_dir>/images/N.png` before submit and hooks receive `scratchpad_dir`; `pastedImages()` OCRs files newer than 10 minutes not yet listed in `$CLAUDE_PLUGIN_DATA/<session>.images`, blocks the prompt and writes `N-redacted.png` beside the original. The image block itself cannot be rewritten by a hook.

## Known false positives fixed

- `"name": "Bash"` was masked as a person name and the model then called a tool named by the placeholder. Generic name labels now need two or more capitalised words (`fullNameLike`); first/last-name labels still take one.

## Open work, in priority order

1. **Codex CLI support.** Not implemented. Facts gathered on 2026-09-28: Codex CLI 0.154 has hooks marked stable (`codex features list`), configured in `~/.codex/hooks.json`, `<repo>/.codex/hooks.json` or a `[hooks]` table in `config.toml`, with the same event names and stdin fields as Claude Code (`prompt`, `tool_name`, `tool_input`, `tool_response`). Documented outputs: `decision: "block"` for `UserPromptSubmit` and `PostToolUse`, `hookSpecificOutput.updatedInput` for `PreToolUse`, `additionalContext`, `systemMessage`. Tool output rewriting is not documented, so masking file reads through hooks may be impossible; test `updatedToolOutput` empirically first. A probe with logging hooks under `codex exec` hung without firing (likely waiting on the app-server or a trust prompt) and was killed. If hooks cannot rewrite tool output, the alternative is a local proxy set via `openai_base_url` or `chatgpt_base_url` in `config.toml` that rewrites Responses API `input` items and restores placeholders in streamed deltas. Do not ship or advertise Codex until `PostToolUse` masking is verified.
2. **claude.ai recorded demo.** Done 2026-10-15: `demo/claude-web.gif`, recorded with `PROFILE=<signed-in profile> node demo/chrome-open.js https://claude.ai/new` then `node demo/record-live.js claude.ai "<message>" demo/claude-web.gif`. Sign in to the profile in plain Chrome first (sign-in fails with debugging flags), keep the sidebar collapsed (it shows chat titles); the recorder hides the greeting, which shows the account's first name. Late injection of the scripts into an already-loaded page does not work: claude.ai captures `fetch` at load.
3. **Publishing.** The extension is not on the Chrome Web Store. The Claude Code plugin installs from the repo as its own marketplace and could be submitted to the official Anthropic marketplace once public.
4. **ChatGPT file uploads.** The two-step flow (metadata POST with file size, then a PUT of the bytes to blob storage) is not handled; masking changes the size. Needs a logged-in account to verify. PDF and image uploads in the browser are not inspected at all; a JS PDF text extractor or tesseract.js would be the route.
5. **Detection limits** are stated in the README: pattern based, no bare names in prose, no semantic data, no images. The upgrade path is an NER model.

## Machine-specific notes (owner's Mac)

`prove.js` and the TUI demo use fake APIs by design. Chrome 153 is installed. `asciinema`, `agg`, `ffmpeg`, `expect` are available. The ChatGPT app bundles Codex at `/Applications/ChatGPT.app/Contents/Resources/codex`; `codex` is not on `PATH`.