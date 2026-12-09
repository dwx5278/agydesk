# ⚡ AgyDesk

<p align="center">
  <strong>轻量、零构建、可自托管的多 CLI AI 编程 Web 工作台与移动端 PWA</strong><br/>
  <em>同时支持 Claude Code · OpenAI Codex CLI · Antigravity CLI (<code>agy</code>) · Hermes Agent</em>
</p>

<p align="center">
  <a href="README.md">English</a> | 简体中文
</p>

**AgyDesk** 无需任何前端打包步骤、无需数据库与外部 CDN，一条命令即可在局域网或自托管 Linux 服务器 / NAS 上，通过电脑和手机浏览器使用主流终端 AI Agent（对话、文件管理、Markdown/Mermaid 预览、上下文压缩与交互式终端）。

---

## 界面预览

<table>
  <tr>
    <td width="72%" valign="top">
      <p align="center"><strong>桌面端工作台</strong></p>
      <img src="docs/screenshots/desktop.png" alt="AgyDesk Desktop" width="100%" />
    </td>
    <td width="28%" valign="top">
      <p align="center"><strong>移动端 PWA / 浏览器</strong></p>
      <img src="docs/screenshots/mobile.png" alt="AgyDesk Mobile" width="100%" />
    </td>
  </tr>
</table>

---

## 支持的 CLI 引擎

启动时自动检测宿主机 `PATH` 中已安装的 CLI，开箱即用；输入框工具栏可直接按会话切换引擎、模型与执行模式：

| 引擎 | 命令 | 接入协议 | 多轮续聊 | 模型与执行模式 |
| --- | --- | --- | --- | --- |
| **Claude Code** | `claude` | `stream-json` | `--resume <id>` | 支持（自动 / 仅规划 / 允许编辑） |
| **Codex CLI** | `codex` | `exec --json` | `exec resume <id>` | 支持（full-auto / read-only / workspace-write） |
| **Antigravity CLI** | `agy` | `stream-json` | `--conversation <id>` | 支持（自动 / 仅规划 / 允许编辑）+ 交互选项卡片 |
| **Hermes Agent** | `hermes` | ACP (`hermes acp` JSON-RPC) | `session/resume` | 支持（自动读取 ACP / 配置模型） |

---

## 核心特性

- **多 CLI 插件化引擎**：内置 `lib/adapters/` 适配层，自动探测宿主机可用 CLI，侧边栏会话带引擎标签，未安装项自动灰显提示。
- **结构化流式对话与交互卡片**：实时渲染回答与工具调用卡片，彻底告别终端 TUI 错位；文件编辑工具自动展示红绿 Diff 并支持一键打开预览；`agy` 模式下自动捕获 `ask_question` 并渲染桌面同款单选/多选卡片。
- **一键压缩上下文 (`🗜️ 压缩`)**：自动将长对话浓缩为高密度摘要、重置底层 CLI 会话 ID（完整保留网页记录并插入分割线），下一轮对话自动注入摘要无缝衔接。
- **可折叠右侧文件侧边栏**：支持 **项目 / 全盘目录切换**、右键菜单（复制、剪切、粘贴、重命名、下载、删除、`@` 引用）、拖拽移动与上传、`@` 路径自动补全与 `Ctrl+V` 截图粘贴上传。
- **富文本预览与对话内一键预览**：内置本地 `marked` + `Mermaid v11` 流程图渲染、CSV/TSV 表格、JSON 格式化、HTML 沙箱与图片/PDF/音视频预览；对话中标蓝的 `file://` 与 `@路径` 点击即可直接预览/编辑。
- **交互式 Web 终端**：集成 `xterm.js` + `node-pty`，按会话绑定工作目录，内置手机端虚拟按键条（`Ctrl+C`、`Tab`、`Esc`、`↑`、`↓`、`清屏`、`git status`）。
- **多端适配与灵活布局**：移动端 PWA 全屏运行；支持左右双侧边栏拖拽调宽、字号与对话区宽度调节、智能吸底与深色滚动条。
- **搜索、导出与可选访问保护**：跨会话全文搜索、导出 `.md` / 保存到项目 / 可选思源笔记推送；默认免密便于局域网使用，支持网页端 `🔓` 或 `AGYDESK_PASS` 开启全局鉴权。
- **前端依赖 100% 本地化**：`marked`、`mermaid`、`xterm` 全部内置于 `public/vendor/`，离线内网亦可完整运行。

---

## 快速开始

### 前置条件
- Node.js >= 18
- 已安装并登录至少一个受支持的 CLI（`claude`、`codex`、`agy` 或 `hermes`）

### 1. 本地运行

```bash
git clone https://github.com/dwx5278/agydesk.git
cd agydesk
npm install
npm start
```

默认监听 `http://0.0.0.0:8090`，电脑或手机浏览器打开即可使用。

### 2. 配置 systemd 后台常驻（Linux 推荐）

参考 [deploy/agydesk.service.example](deploy/agydesk.service.example)，将路径替换为实际安装目录并复制到 `~/.config/systemd/user/agydesk.service`：

```bash
mkdir -p ~/.config/systemd/user
cp deploy/agydesk.service.example ~/.config/systemd/user/agydesk.service
# 编辑 ~/.config/systemd/user/agydesk.service 中的路径与环境变量
systemctl --user daemon-reload
systemctl --user enable --now agydesk.service
```

配置 `Restart=always` 后，网页端 `⚙️ 设置 → 🔄 重启后端服务` 按钮即可一键平滑重启。

### 3. Docker 运行（可选）

```bash
docker compose up -d --build
```

> 如需在容器内调用宿主机的 CLI 与认证目录，请在 `docker-compose.yml` 中按需挂载对应二进制与配置目录。

---

## 配置项说明

所有可选配置均可通过网页右上角 **`⚙️ 系统设置`** 修改（持久化于 `data/settings.json`），也可通过环境变量覆盖（参见 `.env.example`）：

| 环境变量 | 说明 | 默认值 |
| --- | --- | --- |
| `PORT` | HTTP 服务监听端口 | `8090` |
| `HOST` | 监听地址 | `0.0.0.0` |
| `DEFAULT_CWD` | 默认工作目录 | 当前系统用户主目录 (`os.homedir()`) |
| `AGYDESK_PASS` | 访问密码（可选，设置后开启全局鉴权） | 空（可在网页端设置） |
| `SIYUAN_URL` | 思源笔记服务地址（可选） | 空（未配置时隐藏按钮） |
| `SIYUAN_TOKEN` | 思源笔记 API Token（可选） | 空 |
| `SIYUAN_INBOX_ID` | 思源笔记默认笔记本 ID（可选） | 空 |

---

## 安全建议

- AgyDesk 提供工作区文件读写与完整交互式终端能力。
- **仅在可信局域网内使用**时可保持免密；如需通过内网穿透或反向代理暴露至公网，**务必启用访问密码**（网页端 `🔓` 或 `AGYDESK_PASS`）并配合 HTTPS 使用。

---

## License

[MIT](LICENSE)
