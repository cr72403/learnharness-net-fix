# LearnHarness 网络稳定性修复插件（lh-net-fix）

修复 LearnHarness 在生成题目解析等模型请求时偶发出现的红色报错：

```text
Something went wrong: Request timed out.: Connect Timeout Error
(attempted addresses: ..., timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)
```

## 问题原因

LearnHarness 的服务端使用 Node.js 内置 `fetch` / `undici` 调用模型接口。undici 默认的连接超时只有 **10 秒**；当网络到模型服务（例如 `opencode.ai`）的链路抖动、连接建立较慢时，请求会在 10 秒时被直接中断，应用把错误显示成「Request timed out」。

这不是题目答错，也不是解析内容出错，而是模型请求超时。

## 这个插件做了什么

插件通过 LearnHarness 自带的本地插件机制运行在服务端进程内，**不修改 `/Applications/LearnHarness.app` 本体**，因此不需要给应用目录提权，也不会被应用更新覆盖。

启用后在服务端进程内：

1. 把全局 undici 连接超时从 10 秒提高到 **30 秒**；
2. 把响应头 / 响应正文超时提高到 **10 分钟**（避免长解析被截断）；
3. 包裹 `globalThis.fetch`：在还没收到响应前遇到连接类错误时自动重试，默认最多 **4 次尝试**（首次 + 3 次重试），等待间隔为 300ms、600ms、1200ms。

会触发重试的错误码：`UND_ERR_CONNECT_TIMEOUT`、`UND_ERR_HEADERS_TIMEOUT`、`UND_ERR_SOCKET`、`ETIMEDOUT`、`ECONNRESET`、`ECONNREFUSED`、`ENETUNREACH`、`EHOSTUNREACH`、`ENOTFOUND`、`EAI_AGAIN`、`EPIPE`。

> 插件只缓解「连接偶发超时」。如果当前网络完全无法访问模型服务，或者需要代理才能访问，重试多次后仍会报错，这时需要检查网络或代理。

## 环境要求

- macOS（Apple Silicon / Intel 均可）
- LearnHarness 0.9.x（已在 0.9.2 验证，`minAppVersion: 0.9.0`）
- `/usr/bin/python3`（macOS 自带，用于更新 `plugins-state.json`）

## 安装

**先完全退出 LearnHarness**（菜单栏退出，或按 `Cmd+Q`），然后在仓库目录执行：

```bash
./scripts/install.sh
```

脚本只会写入当前用户的 LearnHarness 数据目录：

```text
~/Library/Application Support/LearnHarness/
├── data/plugins/lh-net-fix/
│   ├── dist/manifest.json
│   ├── dist/backend.cjs
│   └── data/agents/
├── data/plugins-state.json        # 写入 "lh-net-fix": true
└── patches/
    ├── undici/                    # 随附的 undici 8.14.1（MIT）
    └── lh-net-fix.log             # 运行日志
```

安装完成后重新打开 LearnHarness，查看日志确认插件生效：

```bash
tail -n 20 "$HOME/Library/Application Support/LearnHarness/patches/lh-net-fix.log"
```

正常会看到类似：

```text
[...] dispatcher installed (connect timeout 30000ms, ...)
[...] retry wrapper installed; activation complete for plugin lh-net-fix
[...] self-test fetch opencode.ai: HTTP 200
```

之后回到之前失败的对话，点击红色报错旁边的 **Retry**，或者重新发送一次消息即可。

> 如果已经手动装过旧版 `lh-net-fix`，也可以直接再次运行安装脚本覆盖更新；更新后请重启 LearnHarness。

## 卸载

先完全退出 LearnHarness，然后执行：

```bash
./scripts/uninstall.sh
```

脚本会删除插件目录、移除 `plugins-state.json` 中的启用项，并清理 `patches/undici` 和日志。重新打开 LearnHarness 即恢复原状。

也可以在 LearnHarness 的插件设置中停用 `网络稳定性修复`，然后重启应用。

## 可选配置

以下环境变量在 LearnHarness 启动前设置才会生效（一般不需要改）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LH_NET_CONNECT_TIMEOUT_MS` | `30000` | 单次连接建立超时（毫秒） |
| `LH_NET_HEADERS_TIMEOUT_MS` | `600000` | 等待响应头超时 |
| `LH_NET_BODY_TIMEOUT_MS` | `600000` | 读取响应正文超时 |
| `LH_NET_MAX_ATTEMPTS` | `4` | 最多尝试次数（含首次） |
| `LH_NET_RETRY_BASE_MS` | `300` | 首次重试等待，之后翻倍 |
| `LH_NET_RETRY_MAX_DELAY_MS` | `2000` | 单次重试等待上限 |

## 项目结构

```text
learnharness-net-fix/
├── plugin/
│   ├── manifest.json          # 插件清单
│   ├── backend.cjs            # 插件后端：dispatcher + fetch 重试
│   └── data/agents/           # 插件数据目录占位
├── scripts/
│   ├── install.sh
│   └── uninstall.sh
├── vendor/
│   ├── undici-8.14.1.tgz      # 随附 undici，离线安装
│   └── UNDICI-LICENSE
├── test/
│   └── retry.test.cjs
├── LICENSE
└── README.md
```

## 测试

不需要启动 LearnHarness，用 Electron 自带的 Node 运行（或任意 Node.js 22+）：

```bash
ELECTRON_RUN_AS_NODE=1 /Applications/LearnHarness.app/Contents/MacOS/LearnHarness test/retry.test.cjs
```

## 已知限制

- 依赖 LearnHarness 0.9.x 的本地插件后端机制（`data/plugins/<id>/dist/backend.cjs` 的 `activate(context)`）。如果未来版本改动插件 API，可能需要相应调整。
- 只包裹 Node 服务端进程的全局 `fetch`；如果应用改为其他 HTTP 客户端或绕过全局 `fetch`，插件不会生效。
- 不解决网络本身不可达、需要代理或 DNS 被污染的问题。
- 日志包含请求失败的错误码和重试次数，不包含 API Key 或对话内容。

## 许可

本项目代码采用 [MIT License](LICENSE)。

`vendor/undici-8.14.1.tgz` 来自 [undici](https://github.com/nodejs/undici) 8.14.1，同样采用 MIT License，见 [vendor/UNDICI-LICENSE](vendor/UNDICI-LICENSE)。

本项目与 LearnHarness 官方无关，是社区本地修复插件。
