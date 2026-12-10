# dsh-quote-bookmarks

给 DeepSeek Harness 网页版加**引文书签**：在对话里划选一段话，点浮出的「书签」就收藏；会话变长以后，从书签面板里点一下，直接滚回那段话并高亮原文。

数据落盘成一条条 Markdown，可以用 Obsidian、Everything、任何文本工具检索。

## 功能

- **划选即收藏**：选中对话里任意一段文字，选区上方浮出「🔖 书签」按钮，点一下落盘
- **输入框书签入口**：输入框右侧的 🔖 按钮带总数量角标（常驻加载，不必先打开面板），点开是全部书签
- **一键跳回**：按消息行的稳定锚点 `anchorKey` 精确滚动定位，再用 CSS Custom Highlight 高亮当初选中的那段原文（约 5 秒）
- **自动去重**：同一行、同一段原文重复收藏会复用已有记录，不会产生重复文件
- **删除与刷新**：面板内 hover 出现 ×，可随时删掉不要的书签
- **按会话区分**：面板默认只列当前会话的书签，顶部可切到「全部」；「全部」视图里当前会话的条目左侧有橙色竖线
- **自诊断**：槽位注册 / 渲染失败时，页面左下角会显示一条红色提示条（可点击关闭），不会只写进 console

## 占用位置

| 位置 | 内容 |
|---|---|
| 输入框右侧工具位（`conversation.input.right` 槽位） | 🔖 书签入口与面板 |
| 选区上方浮动条 | 划选后出现的收藏按钮 |

## 数据落盘

默认目录：`<DSH_HOME>/storages/quote-bookmarks/`（Windows 上是 `C:\Users\<你>\.dsh\storages\quote-bookmarks`）。

每条书签一个 Markdown 文件，文件名形如 `20261210-153000-1a2b3c4d5e6f.md`：

```markdown
---
title: "选中的那段话前 30 字"
created: 2026-12-10T15:30:00.000Z
source: dsh
id: 1a2b3c4d5e6f
sessionId: session-xxxx
anchorKey: "消息行的锚点 key"
quote: "完整原文"
prefix: "前文……"
suffix: "……后文"
note: ""
---

# 标题

> 完整原文
```

想换目录，写一个 `~/.dsh/storages/quote-bookmarks-config.json`：

```json
{ "dir": "D:/Notes/DSH 书签" }
```

## 接口

宿主半区注册了四条同源路由（刻意避开 `/api` 前缀——那一段被 `dsh-client-connection` 独占）：

| 路由 | 方法 | 用途 |
|---|---|---|
| `/dsh-quote-bookmarks/info` | GET | 当前落盘目录 |
| `/dsh-quote-bookmarks/list?sessionId=<id>` | GET | 书签列表（按创建时间倒序） |
| `/dsh-quote-bookmarks/add` | POST | 新增一条（自动去重） |
| `/dsh-quote-bookmarks/remove` | POST | 删除一条 |

## 结构

```
dsh-quote-bookmarks/
├── package.json        # 双面插件清单：dsh.bundle + dsh.client
├── cordis.patch.yml    # bundle 补丁层（插入插件行）
├── lib/
│   ├── index.js        # 宿主半区：HTTP 路由 + Markdown 落盘
│   └── client.js       # 浏览器半区：选区浮条 + 面板 + 跳回高亮（手写加载器 bundle，无构建步骤）
└── README.md
```

浏览器半区是手写的加载器格式（`window.__ModuleLoader__.load({ id, factory })`），**不需要构建**，改完直接生效。

## 安装

### 方式一：从 GitHub 安装（推荐）

```powershell
dsh plugin --profile web add github:abc3147342582-ship-it/dsh-quote-bookmarks
```

装完重启 `dsh web`（宿主半区需要重新加载）：

```powershell
dsh web
```

`dsh plugin add` 会通过 pnpm 拉取仓库、检测到包里的 `dsh.bundle` 声明后自动加入 `dsh.profile.bundles`。本包已提交打包产物、**没有构建步骤**，安装时不需要跑编译。

### 方式二：本地开发（软链，改码即生效）

```powershell
dsh plugin --profile web add C:/path/to/dsh-quote-bookmarks
```

或在 profile 的 `package.json` 里手工登记一个 `link:` 依赖 + 在 `~/.dsh/profiles/web/cordis.patch.yml` 补一行：

```yaml
- insert:
    - id: quote-bookmarks
      name: dsh-quote-bookmarks
```

### 更新

- **浏览器半区（`lib/client.js`）改动**：刷新页面即可，client 侧有 HMR 会自动重建 bundle
- **宿主半区（`lib/index.js`）改动**：必须重启 `dsh web`——ESM 模块缓存，热替换不生效

## 卸载

1. 从 `~/.dsh/profiles/web/cordis.patch.yml` 删掉 `quote-bookmarks` 的 insert 块
2. 从 `~/.dsh/profiles/web/package.json` 的 `bundles` 与 `dependencies` 删掉 `dsh-quote-bookmarks`
3. 删除 `~/.dsh/profiles/web/node_modules/dsh-quote-bookmarks`
4. 重启 `dsh web`

落盘的 Markdown 不会被插件改动，想清理请手动删除目录。

## 已知限制

- 跳转依赖当前页面已渲染的消息行。目标行太旧、尚未被虚拟化列表渲染时，会自动向上滚动尝试加载（有界），实在找不到会提示「没找到那一行」
- 高亮依赖 CSS Custom Highlight API（Chrome/Edge 105+）；不支持时退化为整行闪烁
- 引用文本按「整行纯文本」匹配定位，同一行里完全相同的一段文字会高亮第一次出现的位置
- 面板数据有 15 秒内存缓存，外部手改 Markdown 后点「↻」强制刷新

## 许可

MIT，见 [LICENSE](./LICENSE)。
