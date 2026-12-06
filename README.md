# ⚡ AgyDesk

**AgyDesk** 是一个轻量、零构建（Zero-Build）的 Web 工作台，专为 **Antigravity CLI (`agy`)** 设计。无需复杂的打包工具，一条命令即可在局域网或自托管服务器上通过电脑和手机浏览器使用 AI 对话、文件管理、Markdown/Mermaid 预览与交互式终端。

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

## 核心特性

- **结构化流式对话**：通过 `agy --output-format stream-json` 实时渲染回答与工具调用卡片，彻底告别终端 TUI 光标重绘与双排错位；自动捕获 `ask_question` 工具并渲染**桌面同款单选/多选交互卡片**，支持勾选、自定义补充与一键提交继续对话。
- **模型与执行模式切换**：输入框上方直接切换可用模型（`agy models`）与执行模式（`自动执行` / `仅规划 plan` / `允许编辑`），并支持消息一键重试。
- **工具调用可视化**：文件编辑类工具自动展示红绿 Diff 对比块，并支持一键在预览浮窗中打开目标文件。
- **可折叠右侧文件侧边栏**：对话时随时展开/收起文件栏，支持**项目 / 全盘目录切换**、**右键上下文菜单**（复制、剪切、粘贴、重命名、下载、删除、`@` 引用）、**拖拽移动文件/文件夹**、拖拽上传，以及输入框 `@` 自动补全与 `Ctrl+V` 截图粘贴上传。
- **富文本预览与对话内一键预览**：内置本地托管的 `marked` + `Mermaid v11` 流程图渲染，支持 Markdown、CSV/TSV 表格、JSON 格式化、HTML 沙箱与图片/PDF/音视频预览；**对话中标蓝的文件链接与 `@路径` 点击即可直接预览**。
- **交互式 Web 终端**：集成 `xterm.js` + `node-pty`，按会话绑定工作目录，顶部内置手机端友好的虚拟按键条（`Ctrl+C`、`Tab`、`Esc`、`↑`、`↓`、`清屏`、`git status`）。
- **多端适配与灵活布局**：响应式布局适配手机屏幕，支持 PWA「添加到主屏幕」全屏运行；支持**左右双侧边栏拖拽拉伸宽度**、调节字号与对话区宽度、智能吸底与深色主题滚动条。
- **搜索、导出与可选集成**：支持跨会话全文搜索、导出为 `.md` 文件、保存到项目目录，以及可选的思源笔记（SiYuan Note）一键推送。
- **可选访问保护**：默认免密便于个人局域网使用；在网页端 `🔓` 或通过 `AGYDESK_PASS` 环境变量即可启用 `scrypt` + 签名 Cookie 访问保护（覆盖所有 HTTP API 与 WebSocket）。
- **前端依赖完全本地化**：`marked`、`mermaid`、`xterm` 均托管于 `public/vendor/`，内网离线环境亦可完整运行。

---

## 目录结构

```text
.
├── server.js                    # 主入口：HTTP 路由、WebSocket、agy 与 PTY 调度
├── lib/
│   ├── config.js                # 环境变量、路径与 settings.json 持久化
│   ├── auth.js                  # 可选访问密码校验与签名 Cookie
│   └── http.js                  # 请求体解析、JSON 响应与静态资源安全托管
├── public/
│   ├── index.html               # 页面骨架
│   ├── styles.css               # 深色主题与响应式样式
│   ├── manifest.json            # PWA 清单
│   ├── icon.svg                 # 应用图标
│   ├── js/app.js                # 前端交互逻辑
│   └── vendor/                  # 本地化第三方静态依赖
├── deploy/
│   └── agydesk.service.example  # systemd 用户级后台服务模板
├── data/                        # 运行时数据目录（已被 .gitignore 忽略）
├── .env.example                 # 环境变量示例
├── Dockerfile
├── docker-compose.yml
└── package.json
```

---

## 快速开始

### 前置条件
- Node.js >= 18
- 已安装并登录 `agy` CLI（确保 `agy` 在系统 `PATH` 中可执行）

### 1. 本地运行

```bash
git clone https://github.com/dwx5278/agydesk.git
cd agydesk
npm install
npm start
```

默认监听 `http://0.0.0.0:8090`，浏览器打开即可使用。

### 2. 配置 systemd 后台常驻（Linux 推荐）

参考 [deploy/agydesk.service.example](deploy/agydesk.service.example)，将路径替换为你的实际安装目录并复制到 `~/.config/systemd/user/agydesk.service`：

```bash
mkdir -p ~/.config/systemd/user
cp deploy/agydesk.service.example ~/.config/systemd/user/agydesk.service
# 编辑 ~/.config/systemd/user/agydesk.service 中的路径与环境变量
systemctl --user daemon-reload
systemctl --user enable --now agydesk.service
```

配置 `Restart=always` 后，网页端 `⚙️ 设置 → 🔄 重启后端服务` 按钮即可实现一键平滑重启。

### 3. Docker 运行（可选）

```bash
docker compose up -d --build
```

> 如需在容器内调用宿主机的 `agy` CLI 与认证目录，请在 `docker-compose.yml` 中按需挂载对应的二进制与配置目录。

---

## 配置项说明

所有可选配置均可通过网页右上角 **`⚙️ 系统设置`** 直接修改（持久化于 `data/settings.json`），也可通过环境变量覆盖（参见 `.env.example`）：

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
