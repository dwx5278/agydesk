# ⚡ AgyDesk

<p align="center">
  <strong>Lightweight, zero-build, self-hosted Web Workspace & Mobile PWA for AI Coding CLIs</strong><br/>
  <em>Supports Claude Code · OpenAI Codex CLI · Antigravity CLI (<code>agy</code>) · Hermes Agent</em>
</p>

<p align="center">
  English | <a href="README_CN.md">简体中文</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=node.js&logoColor=white" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/Zero--Build-Vanilla%20JS-3b82f6" alt="Zero-Build" />
  <img src="https://img.shields.io/badge/CLI-Claude%20%7C%20Codex%20%7C%20Agy%20%7C%20Hermes-8b5cf6" alt="Multi-CLI" />
  <img src="https://img.shields.io/badge/License-MIT-green" alt="MIT License" />
</p>

**AgyDesk** turns your local or remote Linux machine / NAS into a clean, fast browser workspace for terminal AI agents — with structured streaming chat, side-by-side file management, Mermaid/Markdown preview, context compaction, and a mobile-friendly web terminal. No Vite/Webpack build step, no database, no CDN dependencies.

---

## Preview

<table>
  <tr>
    <td width="72%" valign="top">
      <p align="center"><strong>Desktop Workspace</strong></p>
      <img src="docs/screenshots/desktop.png" alt="AgyDesk Desktop" width="100%" />
    </td>
    <td width="28%" valign="top">
      <p align="center"><strong>Mobile PWA / Browser</strong></p>
      <img src="docs/screenshots/mobile.png" alt="AgyDesk Mobile" width="100%" />
    </td>
  </tr>
</table>

---

## Supported CLI Engines

AgyDesk automatically detects installed CLIs from your `PATH` on startup — zero configuration required. You can switch engines per session right from the composer toolbar.

| Engine | Binary | Protocol | Multi-turn Resume | Model & Mode Switch |
| --- | --- | --- | --- | --- |
| **Claude Code** | `claude` | `stream-json` | `--resume <id>` | Yes (`auto` / `plan` / `accept-edits`) |
| **Codex CLI** | `codex` | `exec --json` | `exec resume <id>` | Yes (`full-auto` / `read-only` / `workspace-write`) |
| **Antigravity CLI** | `agy` | `stream-json` | `--conversation <id>` | Yes (`auto` / `plan` / `accept-edits`) + interactive Q&A cards |
| **Hermes Agent** | `hermes` | ACP (`hermes acp` JSON-RPC) | `session/resume` | Yes (auto-detected from ACP / config) |

---

## Key Features

- **Multi-CLI Engine Architecture**: Pluggable `lib/adapters/` layer auto-detects installed CLIs (`claude`, `codex`, `agy`, `hermes`) and shows clear session badges in the sidebar.
- **Structured Streaming & Diff Cards**: Renders streaming responses and tool calls as clean cards instead of broken TUI redraws; file edit tools display red/green diff blocks with one-click file preview. Also renders desktop-style single/multi-select interactive cards for `ask_question` prompts.
- **One-Click Context Compaction (`🗜️`)**: Summarizes long conversations into a high-density brief, resets the underlying CLI session ID (keeping full web history + a visual divider), and automatically injects the summary into the next turn.
- **Side-by-Side File Manager**: Collapsible right drawer with **Project / Full-FS** toggle, right-click context menu (copy, cut, paste, rename, download, delete, `@` mention), drag-and-drop move/upload, `@` path autocomplete, and `Ctrl+V` screenshot paste upload.
- **Rich File Preview & Clickable Links**: Built-in offline `marked` + `Mermaid v11` rendering, CSV/TSV tables, JSON formatter, HTML sandbox, and image/PDF/audio/video preview. Click any `file://` link or `@path` inside chat messages to preview or edit immediately.
- **Mobile-Ready Web Terminal**: Integrated `xterm.js` + `node-pty` bound to each session's working directory, complete with a mobile virtual key toolbar (`Ctrl+C`, `Tab`, `Esc`, `↑`, `↓`, `clear`, `git status`).
- **Responsive Layout & PWA**: Installable to mobile home screens; resizable left & right sidebars, adjustable font size and chat width, smart auto-scroll, and dark scrollbars.
- **Search, Export & Optional Auth**: Full-text cross-session search, Markdown export (download, save to project, or optional SiYuan Note push), and optional `scrypt` + signed-cookie password protection (`AGYDESK_PASS` or UI toggle).
- **100% Offline-Capable Frontend**: All frontend vendor assets (`marked`, `mermaid`, `xterm`) are bundled locally in `public/vendor/`.

---

## Quick Start

### Prerequisites
- **Node.js >= 18**
- At least one supported AI CLI installed and signed in on your machine (`claude`, `codex`, `agy`, or `hermes`).

### 1. Run Locally

```bash
git clone https://github.com/dwx5278/agydesk.git
cd agydesk
npm install
npm start
```

Open `http://localhost:8090` (or `http://<your-lan-ip>:8090` from your phone).

### 2. Run as a Linux `systemd` User Service (Recommended)

Use [deploy/agydesk.service.example](deploy/agydesk.service.example) as a template:

```bash
mkdir -p ~/.config/systemd/user
cp deploy/agydesk.service.example ~/.config/systemd/user/agydesk.service
# Edit paths / environment variables in ~/.config/systemd/user/agydesk.service
systemctl --user daemon-reload
systemctl --user enable --now agydesk.service
```

With `Restart=always`, you can restart the backend smoothly from the web UI (`⚙️ Settings → 🔄 Restart Server`).

### 3. Docker (Optional)

```bash
docker compose up -d --build
```

> To invoke host CLIs (`claude`, `codex`, `agy`, `hermes`) and credentials inside Docker, mount the corresponding binaries and config directories in `docker-compose.yml`.

---

## Configuration

All optional settings can be edited via **`⚙️ Settings`** in the top bar (stored in `data/settings.json`) or overridden via environment variables (see `.env.example`):

| Environment Variable | Description | Default |
| --- | --- | --- |
| `PORT` | HTTP server port | `8090` |
| `HOST` | Bind address | `0.0.0.0` |
| `DEFAULT_CWD` | Default workspace directory | `os.homedir()` |
| `AGYDESK_PASS` | Optional access password (enables global auth) | Empty (configurable in UI) |
| `SIYUAN_URL` | Optional SiYuan Note server URL | Empty |
| `SIYUAN_TOKEN` | Optional SiYuan Note API token | Empty |
| `SIYUAN_INBOX_ID` | Optional SiYuan Note target notebook ID | Empty |

---

## Project Structure

```text
.
├── server.js                    # Entry point: HTTP API, WebSocket, PTY & session orchestration
├── lib/
│   ├── adapters/                # Pluggable CLI engine adapters
│   │   ├── index.js             # Registry & automatic PATH detection
│   │   ├── agy.js               # Antigravity CLI adapter (stream-json)
│   │   ├── claude.js            # Claude Code adapter (stream-json)
│   │   ├── codex.js             # OpenAI Codex CLI adapter (exec --json)
│   │   └── hermes.js            # Hermes Agent adapter (ACP JSON-RPC)
│   ├── config.js                # Environment variables, paths & settings.json persistence
│   ├── auth.js                  # Optional password auth & signed cookies
│   └── http.js                  # Body parsers, JSON helpers & static asset serving
├── public/                      # Zero-build frontend (index.html, styles.css, js/app.js, vendor/)
├── deploy/                      # systemd user service template
├── Dockerfile
└── docker-compose.yml
```

---

## Security Notice

- AgyDesk provides full workspace file read/write and interactive shell access.
- Passwordless mode is intended **only for trusted local networks**. If exposing via reverse proxy or tunnel, **always enable authentication** (`🔓` in UI or `AGYDESK_PASS`) over HTTPS.

---

## License

[MIT](LICENSE)
