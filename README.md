# 华为云空间（dsh-huawei-cloud-space）

DeepSeek Harness 插件：把华为云空间（华为云盘）接入 DSH，让助手通过 `hwcloud_space` 工具浏览、搜索、上传、下载和整理云盘文件。

仓库：https://github.com/min684/dsh-huawei-cloud-space

## 功能

一个工具 `hwcloud_space`，用 `action` 区分操作：

| action | 作用 |
|---|---|
| `status` | 查看是否已登录、账号名、登录状态是否过期/设备未受信任 |
| `login` | 打开专用 Edge/Chrome 窗口，用户在窗口里扫码或密码登录；插件只读取 `cloud.huawei.com` 的 Cookie |
| `import_cookies` | 直接导入已有 Cookie 字符串、Chrome/Edge 扩展导出的 JSON，或本地 Cookie 文件路径 |
| `logout` | 清除插件保存的登录凭据 |
| `list` | 列目录（路径以 `/` 开头，根目录为 `/`；支持 `cursor` 翻页） |
| `search` | 按名称包含匹配在目录树里搜索（`path` 指定起点，`max_depth` 限制深度） |
| `info` | 查看文件/文件夹详情（大小、修改时间、sha256 等） |
| `download` | 下载到本地；默认保存到工作区 `huawei-cloud-downloads/`，可用 `save_path` 指定 |
| `upload` | 上传本地文件到指定云盘文件夹；可用 `name` 改云端文件名 |
| `mkdir` | 新建文件夹 |
| `move` | 移动文件/文件夹到目标文件夹（`ids` 或 `path` 指定源，`to` 指定目标） |
| `rename` | 重命名一个文件或文件夹 |
| `delete` | 移入回收站（`ids` 或 `path`，可批量） |
| `restore` | 从回收站恢复（`ids` 必填） |
| `space` | 查看云空间容量信息 |

云盘里的对象也可以用 `id:<文件ID>` 直接指定，不依赖路径。

## 安装

npm 包：https://www.npmjs.com/package/dsh-huawei-cloud-space

### 方式一：从 npm 安装（推荐）

在 DSH Desktop 的 **插件**（Plugins）页面 → **添加插件**（Add plugin），填入包名：

```
dsh-huawei-cloud-space
```

或者在会话里让助手用 `plugin_manager` 的 `install_bundle`，`target` 填 `dsh-huawei-cloud-space`。

### 方式二：从 Release 下载

1. 打开 [Releases](https://github.com/min684/dsh-huawei-cloud-space/releases)，下载最新的 `dsh-huawei-cloud-space-<版本>.zip`
2. 解压到一个你方便的位置（例如 `D:\DSH-Plugins\`）
3. 在 DSH Desktop 里打开 **插件**（Plugins）页面 → **添加插件**（Add plugin）
4. 选择解压出来的 `dsh-huawei-cloud-space-<版本>` 目录（里面有 `package.json` 的那一层）
5. 在插件列表里启用/确认「华为云空间」这一行
6. 新开一个会话，工具 `hwcloud_space` 就会出现

### 方式三：克隆仓库本地安装

```bash
git clone https://github.com/min684/dsh-huawei-cloud-space.git
```

然后在 **插件**（Plugins）页面 → **添加插件**（Add plugin）选择这个目录。

也可以在有权限的会话里让助手用 `plugin_manager` 的 `install_bundle`，`target` 填插件所在目录的绝对路径。

### 发现与收录

仓库带有 `dsh-plugin` 话题，DeepSeek Harness 的社区插件市场（如 1024 Store 等）会自动检索并收录；npm 包已发布为 `dsh-huawei-cloud-space`。

## 使用

首次使用：

```
hwcloud_space action="status"
→ 未登录

hwcloud_space action="login"
→ 弹出 Edge 窗口，用户登录华为云空间（含可能的短信/设备验证）
→ 登录成功后提示"登录成功：<账号名>"

hwcloud_space action="list" path="/"
hwcloud_space action="download" path="/文档/报告.pdf"
hwcloud_space action="upload" local_path="报告.pdf" path="/文档"
```

登录 Cookie 过期后再执行一次 `login` 即可。`import_cookies` 适合不方便弹窗时使用：从已登录 `cloud.huawei.com` 的浏览器里复制 `Cookie` 请求头（需要 `isLogin`、`userId`、`CSRFToken` 等字段），粘贴给插件或传文件路径。

## 登录与安全

- 登录在独立的专用浏览器配置目录（默认 `%LOCALAPPDATA%\dsh-huawei-cloud-space\edge-profile`）里进行，不会动你日常浏览器的登录状态；`login` 的 `reset_profile: true` 可清空该目录重新登录。
- 插件不接触账号密码，只读取 `cloud.huawei.com` 域的 Cookie（以及华为登录共享的少量域 Cookie）。
- Cookie 等登录状态用 `ctx.credentials` 的 grant 记录保存（键 `dsh-huawei-cloud-space/session`），不写入普通配置文件；`logout` 会删除记录。
- 所有网络请求由插件在本机直接发往 `cloud.huawei.com`（及文件预签名地址），不经过第三方服务器。

## 环境与限制

- 需要本机装有 Microsoft Edge 或 Google Chrome（优先 Edge，可用环境变量 `DSH_HWCLOUD_BROWSER` 指定浏览器可执行文件路径）。
- 仅支持 Windows（使用本机浏览器 + CDP 读取 Cookie）。
- 需要 Node.js `^22.19.0 || >=24.0.0`，DSH `^0.2.3-alpha.3`。
- 华为云盘私有接口没有公开文档，接口行为可能变化；如遇失败，先试 `status` 看是否登录失效/设备未受信任。
- 按路径定位文件时，插件从根目录逐层遍历目录查找（最多 120 个文件夹、深度 5）；非常深的目录建议直接用 `id:<ID>`。
- 上传是单请求流式上传，没有分片/断点续传；超大文件可能受网络或业务限制。
- `delete` 是移入回收站（不是永久删除）；`restore` 针对回收站里的文件 ID。
- 不支持分享链接、文件版本历史等接口。

## 开发与测试

```
node test/run.mjs
```

测试用本地 mock HTTP 服务（`test/mock-fetch.mjs`）和假的 Cookie/浏览器上下文，校验路径解析、分页、请求结构、上传/下载、工具层参数校验与错误映射，不会访问华为线上账号。本次自测结果：24 项全部通过。

依赖说明：`test/run.mjs` 默认用 `DSH_HWCLOUD_DSH_TOOLS` 环境变量（或 `tools/asar-extract/dsh/node_modules/@deepseek-ai/dsh-tools`）加载 `defineTool`；修改插件源码后重跑即可。
