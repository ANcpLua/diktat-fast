# Diktat Fast

macOS desktop dictation powered by the Google Gemini API, built around recoverable local audio, an editable bilingual lexicon, hard-capped local spending guards, verified text-field insertion, and a local CLI / MCP bridge.

## Features

- **Live preview + local chunked audio recovery:** Streams 16 kHz mono PCM to `gemini-3.5-transcribe-live` while saving 1-second WebM chunks locally so disconnects, cancellations, or crashes preserve saved audio and drafts (a crash or force quit may still lose the final unsaved ~1-second audio chunk and up to ~500 ms of live preview).
- **Batch transcription & optional polish:** Re-transcribe any saved or imported WAV/WebM recording with `gemini-3.5-transcribe` (`store: false`, remote file deleted after transcription) and optionally clean up wording with `gemini-3.8-flash`.
- **Automatic bilingual speech (DE + EN):** Supports automatic German/English code-switching within the same recording, or explicit German / English selection.
- **Editable lexicon with 2-day project focus:** Holds up to 100 entries (up to 10 spoken aliases each) scoped to **General** or **Project** (2-day temporary focus), learns short technical-name corrections from edits, sends active terms as Gemini vocabulary hints, and applies whole-word alias replacements after batch transcription.
- **Floating high-contrast voice controls + menu bar:** Large **Start**, **Pause / Resume**, **Stop & Insert** (or **Stop & Save**), and **Insert saved words / Copy text** controls with sound-level meter and written state labels.
- **Verified direct insertion (macOS Accessibility):** Captures the focused `AXTextField`, `AXTextArea`, or `AXComboBox` before recording (refusing password/protected fields), replaces tabs and newlines with spaces and strips control characters before pasting, and never steals focus from a switched app. When direct insertion is enabled, an explicit **Stop, Insert & Send / Run** button is available only in ChatGPT (`com.openai.codex`), Claude (`com.anthropic.claudefordesktop`), and Ghostty (`com.mitchellh.ghostty`) and presses Return only after `AXValue` confirms the text appeared.
- **Local spending & failure guards:** Enforces 1 concurrent cloud job, 6 requests/minute, $3 rolling 24-hour reservations, configurable monthly/30-day estimate limit ($15 default, $1–$90 range), $0.10 max estimate per job, an additional $1 cumulative cap for synthetic/diagnostic tests (still bounded by the inherited `CloudGuard` and `Store` limits), and a 15-minute cooldown on HTTP 401/402/403/429 or 3 consecutive failures.
- **Local Unix-socket CLI & MCP server:** Control and diagnose the running app over a `0600` Unix socket authenticated by a random `0600` token — with read-only diagnostics and safe controls that never press Send.

## Architecture

```text
.
├── assets/
│   └── fixtures/           # Synthetic speech sample used by "Test live connection with sample speech"
├── scripts/
│   └── build-app.py        # Packages Electron, koffi native bindings, src/, assets/, and package.json into Diktat Fast.app
├── src/
│   ├── main/               # Electron main process (index.cjs), IPC routing (ipc.cjs), main preload
│   ├── core/               # Atomic storage & usage ledger, Gemini batch client, lexicon, key validation, diagnostics
│   ├── live/               # Real-time WebSocket session protocol & LiveManager
│   ├── guards/             # CloudGuard (concurrency, RPM, rolling 24h/30d caps, cooldown) & TrialGuard ($1 test cap)
│   ├── macos/              # koffi Accessibility text insertion, verified submit, LaunchAgent, focus tracking
│   ├── bridge/             # Local 0600 Unix-socket server, CLI & JSON-RPC stdio MCP server (cli.cjs)
│   └── renderer/
│       ├── app/            # Main review, lexicon, and settings window (HTML/CSS/JS)
│       ├── hud/            # Floating always-on-top voice-control panel & preload
│       └── audio/          # 16 kHz PCM resampler, AudioWorklet processor, bounded IPC queue
└── test/                   # Unit, safety, live-streaming, pause, destination, submit, credential, bridge, and build tests
```

## Requirements

- **macOS 13+** (Apple Silicon or Intel)
- **[Bun](https://bun.sh/)** or **Node.js 22.12+**
- **Python 3.9+** (only for packaging a standalone `.app` bundle with `scripts/build-app.py`)
- A **Google Gemini API key** from [Google AI Studio](https://aistudio.google.com/api-keys)

## Quick Start (Development)

```sh
git clone https://github.com/ANcpLua/diktat-fast.git
cd diktat-fast
bun install        # or: npm install
bun run start      # or: npm start
```

The first launch automatically downloads the Electron binary (`electron@45.8.2`) if it is not yet cached.

## Building a Standalone macOS `.app` Bundle

`scripts/build-app.py` packages the installed Electron runtime, `src/`, `assets/`, `package.json`, and `koffi`'s macOS native bindings into a self-contained `Diktat Fast.app` bundle and signs it (ad-hoc by default):

```sh
bun install
python3 scripts/build-app.py
```

By default this creates `dist/Diktat Fast.app` and refuses to overwrite an existing bundle unless `--force` is passed.

Install directly into `~/Applications` with a `diktat-fast` CLI/MCP wrapper at `~/.local/bin/diktat-fast` (ensure `~/.local/bin` is on your `PATH`):

```sh
python3 scripts/build-app.py \
  --output "$HOME/Applications/Diktat Fast.app" \
  --cli-wrapper "$HOME/.local/bin/diktat-fast"
```

Useful flags:

| Flag | Default | Description |
| --- | --- | --- |
| `--runtime-app PATH` | `node_modules/electron/dist/Electron.app` | Custom Electron `.app` runtime bundle |
| `--output PATH` | `dist/Diktat Fast.app` | Destination `.app` bundle path |
| `--force` | off | Replace an existing output bundle |
| `--bundle-id ID` | `com.ancplua.diktat.fast` | `CFBundleIdentifier` and codesign identifier |
| `--build-number N` | `8` | `CFBundleVersion` |
| `--sign IDENTITY` | `-` | `codesign` identity (`-` for ad-hoc, `none` to skip) |
| `--cli-wrapper PATH` | none | Write an executable `diktat-fast` launcher using the bundled Electron runtime |

> **Ad-hoc signing note:** Rebuilding with `--sign -` changes the bundle's ad-hoc code identity, so macOS may ask you to re-approve Keychain, Microphone, or Accessibility permissions after a rebuild.

## Everyday Use

1. Open **Settings**, paste your Gemini API key, and click **Save & connect**. The key is encrypted locally via Electron's `safeStorage` (macOS Keychain) in `~/Library/Application Support/Diktat Fast/gemini-key.enc` (`0600`).
2. Click the text field where you want dictated text, wait for **✓ Text box ready** (when direct insertion is enabled), and click **Start** — or press **Option + Space**.
3. Use **Pause** / **Resume** to pause microphone capture without closing the live session (note: a paused connection may still incur provider charges).
4. Click **Stop & Insert** (or **Stop & Save** when insertion is off). Live drafts stay saved in the full window for review, editing, batch re-transcription, audio export, or optional **Polish wording**.
5. When direct insertion is enabled and focus changed before a normal **Stop & Insert**, the text is copied to your clipboard so you can paste with **Command + V**, or click the destination field and use **Insert saved words**. When direct insertion is off, the floating panel offers **Copy text** instead.

### Global Shortcuts

- **Option + Space:** Start or finish dictation
- **Option + Shift + C:** Copy the last saved text
- **Escape** (while recording): Cancel and keep the saved draft

### macOS Permissions

- **Microphone:** Required to record audio. With an Apple silicon MacBook lid closed, macOS hardware-disconnects the built-in microphone; select an external microphone in **Settings → Microphone**.
- **Accessibility** (*Privacy & Security → Accessibility*, called *Device Control and Data Access* on some macOS versions): Optional. Required only if you enable **Insert my words into the text field when I stop**. Without it, recording, transcription, and clipboard copy remain fully available.
- **Start at login:** Optional toggle in **Settings** that manages `~/Library/LaunchAgents/com.ancplua.diktat.fast.login.plist`.

### Limits & Spending Controls

- **Session limits:** Live sessions run up to **2 minutes** (including pauses) and reserve `$0.10` locally; batch recordings support up to **10 minutes** / **32 MB**.
- **Local guards:** Configured across `src/core/storage.cjs`, `src/guards/cloud-guard.cjs`, and `src/guards/trial-guard.cjs` (1 concurrent job, 6 requests/minute, $3 rolling 24-hour reservations, $15 default / $1–$90 configurable cap enforced both per calendar month in `storage.cjs` and over rolling 30-day reservations in `cloud-guard.cjs`, $0.10 max estimate per job, $1 total diagnostic test allowance, and a 15-minute cooldown after HTTP 401/402/403/429 or 3 consecutive failures).
- **Provider billing:** Local limits are conservative estimates only and do not modify Google AI Studio caps. Set your project spending cap in [Google AI Studio](https://aistudio.google.com/spend).

## CLI & MCP Server

When Diktat Fast is running, it exposes a local Unix-socket bridge at `~/Library/Application Support/Diktat Fast/bridge/control.sock` (`0600`) authenticated by `access-token` (`0600`). Set `DIKTAT_USER_DATA` to override the data directory for both the app and the CLI.

```sh
# Via wrapper generated with --cli-wrapper (no Node/Bun needed at runtime):
diktat-fast status
diktat-fast doctor
diktat-fast check
diktat-fast logs
diktat-fast last
diktat-fast show | start | pause | resume | stop | copy
diktat-fast mcp

# Or directly from the checkout:
bun ./src/bridge/cli.cjs help
bun run mcp
```

### MCP Tools (`diktat-fast mcp`)

| Tool | Description |
| --- | --- |
| `diktat_status` | Recording phase, microphone, key presence, and bridge status (no keys or transcripts) |
| `diktat_doctor` | Local setup assertions and actionable fixes (no audio or network calls) |
| `diktat_check_connection` | Verifies the saved Gemini key via model metadata (no audio or text generation) |
| `diktat_debug_log` | Recent diagnostic event codes (no credentials, audio, or dictated words) |
| `diktat_last_text` | Reads the latest saved dictation when explicitly requested |
| `diktat_control` | Runs `show`, `start`, `pause`, `resume`, `stop`, or `copy` (never presses Send / Run) |

Example MCP client entry (using the generated wrapper):

```json
{
  "mcpServers": {
    "diktat-fast": {
      "command": "/Users/you/.local/bin/diktat-fast",
      "args": ["mcp"]
    }
  }
}
```

## Testing

The automated test suite covers audio chunk persistence, lexicon scoping and correction detection, spending/rate/cooldown guards, live WebSocket streaming and pause/resume, destination tracking, verified submission, credential validation, local bridge auth/MCP protocol, and `.app` bundle build guards:

```sh
bun test ./test/
# or with Node.js 22.12+:
node --test test/*.test.cjs
```

## License

[MIT](LICENSE)
