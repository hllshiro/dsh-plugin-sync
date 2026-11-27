# deepseek-plugin-sync

**外网取包、内网同步**的工作台：外网 Verdaccio 当 npm 代理把包缓存到本地 storage，本工具负责 DSH 插件清单与索引，内网只要把 storage 目录合并过去就能离线安装。

两边各司其职：

| 位置 | 做什么 |
|---|---|
| 外网机器 | 用 Verdaccio（`<verdaccio>`）代理 npm，需要什么包就装一次，字节落在它的 storage 里 |
| 本仓库 | 维护 DSH 插件清单、暖插件及其依赖闭包、生成 `index.json` |
| 内网 | 把外网 Verdaccio 的 storage 增量合并进内网共享目录，再 `git pull` 拿索引 |

本仓库不保存 tarball，也不发布公共包：源站 storage 是唯一事实来源，缺包只能回源重拉并重新同步。

## 外网获取

### npm（pnpm / yarn 同样适用）

这只依赖 Verdaccio 本身，不需要本工具。任意项目在外网机器上加一个 `.npmrc`：

```ini
registry=<verdaccio>
```

然后正常 `npm install` / `pnpm install` 一次。Verdaccio 按需回源下载，把 metadata 和 tarball 都落进 storage；之后再装同一个包不会再出网。lockfile 里锁定的版本，照常装一遍就会被缓存。

- 私有 scope 沿用 `~/.npmrc` 里的 `@hllshiro:registry=...` 和 `_authToken`，不加也能装公共包。
- 缓存是「被请求过才有」：想覆盖一批包，就带着 lockfile 在外网装一遍。抽查某个包是否已缓存：
  ```bash
  npm view <pkg> version --registry <verdaccio>
  ```
- **靠 postinstall 拉三方资源的包建议换掉**：tarball 会被缓存，但安装脚本里再从 GitHub / CDN 下载的二进制或数据不会进 storage，到内网就装不动。典型是 electron、puppeteer、sharp、node-sass、esbuild 这类「包本身很小、运行时下载大文件」的包。换一个纯 npm 分发的实现，或者在内网配好镜像/离线资源；判断方法是看包有没有 `postinstall`/`install` 脚本并且在里面下载东西。
- pnpm 读同一个 `.npmrc`；它的本地 store 只是硬链接复用，首次下载仍然经过 Verdaccio。

### dsh

DSH 插件就是普通 npm 包，额外要求是 packument 完整保留 `dsh.bundle` 字段——所以插件源必须是可以原样保存元数据的 Verdaccio，**不能用会重建 packument 的 Nexus npm proxy**。

`index.json` 是 DSH 专有的 format 1 索引（列出插件名、版本、tarball、`dsh.bundle` 等），与 npm 的 packument 无关——普通 npm 包缓存只看 storage，不需要它。

本工具维护的是「要同步哪些插件、哪些版本」的清单，并把插件及其依赖闭包暖进同一个 Verdaccio。

#### 快速开始

```bash
node dsh-mirror.mjs init --source <verdaccio> \
                         --target http://npmjs.senjone.com/ \
                         --dsh 0.2.2-rc.5

node dsh-mirror.mjs install dsh-rewind-plugin      # 取 dist-tags.latest
node dsh-mirror.mjs install dsh-n8n-plugin@0.4.0   # 钉版本
node dsh-mirror.mjs list --check                   # 与上游 latest 比对
node dsh-mirror.mjs update                         # 推进指针（--check 只比对不写）
node dsh-mirror.mjs build                          # 生成 index.json 并自检
```

`install` 会对 `dependencies` + `optionalDependencies` 逐个暖一遍（GET 触发源 Verdaccio 落盘，字节算完校验收据即丢弃；`--no-deps` 只暖插件本体）。暖缓存不按任何本地状态短路——每次都真的发请求，由源站自己判断「有就本地返回、没有就回源补」。

#### 版本指针规则

`update` 只认 `dist-tags.latest`，不按「版本号最大」猜：

- `latest` 比清单版本新 → 暖新版本、更新指针；
- `latest` 回退（低于清单版本）→ 默认只告警、不降级（`allowDowngrade` 打开才动）；
- 新版 `engines.dsh` 与 `dshVersion` 不兼容 → 保留旧指针，提示最高兼容版；
- 预发布版本默认跳过（`allowPrerelease` 打开才允许）；
- 相等 → no-op（不碰 tarball）。

#### 配置字段

```json
{
  "sourceRegistry": "<verdaccio>",
  "targetRegistry": "http://npmjs.senjone.com/",
  "dshVersion": "0.2.2-rc.5",
  "history": 1,
  "allowPrerelease": false,
  "allowDowngrade": false,
  "indexTitle": { "en": "Intranet plugins", "zh": "内网插件" },
  "indexDescription": { "en": "Synced from upstream registry", "zh": "从上游注册表同步" },
  "paths": { "manifest": "plugins.json", "out": "." }
}
```

- `sourceRegistry`：外网 Verdaccio，取元数据和暖 tarball 都问它。
- `targetRegistry`：会写进索引的 `source.registry`，DSH 安装时优先问它，必须是内网可访问的 registry 地址。
- `history: 1` 每包只列出当前版本；改 `"all"` 后索引会列出 `seen` 里的所有版本。
- `paths.out` 默认 `.`，即 `index.json` 生成在项目根目录。

## 内网同步

外网 Verdaccio 的 storage 目录，增量合并到内网共享：

```
外网：<外网 Verdaccio 的 storage 目录>（位置由 Verdaccio 配置里的 storage 字段决定）
内网：\\192.168.0.21\repositories\npmjs\storage
```

在能同时访问两边的机器上（外网机器直接写共享即可）：

```powershell
robocopy "<外网 Verdaccio storage>" `
         "\\192.168.0.21\repositories\npmjs\storage" `
         /E /XO /R:2 /W:2
```

- `/E` 带子目录；`/XO` 跳过内网已有且更新的文件，只补新增和变化的——tarball 不可变，实际效果就是「只增不减」。
- **不要用 `/MIR`**：镜像模式会删掉内网独有的包（例如内网自己发布的）。
- 如果连内网自研包（`@hllshiro/*` 这类本地 publish 的）也要同步，storage 根目录的 `.verdaccio-db.json` 一并合并——它记录本地发布包清单；纯代理缓存不依赖它。
- 同步完内网 Verdaccio 不用重启（本地存储按请求读），但 `index.json` 要单独 `git push`：包数据走共享目录，索引走 Git。

校验（在内网机器上）：

```bash
npm view dsh-context version --registry http://npmjs.senjone.com/
```

内网其他项目（非 DSH）也直接把这个 registry 写进项目的 `.npmrc` 即可：

```ini
registry=http://npmjs.senjone.com/
```

**必须用 `http`**：内网 Verdaccio 用自签证书，`https://` 会被 npm 的证书校验直接拦下（`SELF_SIGNED_CERT_IN_CHAIN`），装包失败；不要用 `NODE_TLS_REJECT_UNAUTHORIZED=0` 之类的方式绕过，那等于全局关掉证书校验。

索引侧与包数据分开走：索引仓库发布在 `https://git.senjone.com/npm/dsh-plugin-catalog`（内网 Git，首次推送前先 `git remote add origin https://git.senjone.com/npm/dsh-plugin-catalog`），索引源 URL 固定为
`https://git.senjone.com/npm/dsh-plugin-catalog/raw/branch/main/index.json`。DSH 要求索引 URL 直连 2xx、**不得 301/302**、UTF-8、不带凭据和 `#`。然后在 DSH「插件 → 实验性插件 → 自定义插件索引 → 发现」里添加该 URL。

## 日常同步流程

```bash
node dsh-mirror.mjs update --check        # 先看有没有新版本
node dsh-mirror.mjs update                # 有则推进（暖新版本 + 依赖闭包）
node dsh-mirror.mjs build                 # 重建 index.json
git add -A && git commit -m "sync plugins" && git push
```

再到外网机器上跑一次 `robocopy` 合并 storage，内网即可安装。

## 目录

| 文件 | 说明 |
|---|---|
| `mirror.config.json` | 环境配置（源/目标 registry、DSH 版本、策略），手工维护 |
| `plugins.json` | 插件清单（当前版本 + `seen` 审计），由命令维护，也可手写 |
| `index.json` | **交付物**，`build` 生成并自检，不要手改 |
| `dsh-mirror.mjs` | 工具本体（Node ≥ 22，无第三方依赖） |
| `tools/` | 辅助脚本：闭包核对、ASAR 读取、索引格式参考 |

## 辅助脚本（tools/）

| 脚本 | 用途 |
|---|---|
| `check-closure.mjs` | 对着某个 registry 核对：元数据可达、版本存在、tarball 可 HEAD。默认清单取 `plugins.json` 的顶层插件版本；要查完整依赖闭包就传一个 `pkg@version` 清单文件 |
| `scan-asar.js` / `asar-lite.js` | 读取 DSH 的 `app.asar`，查插件市场实现细节 |
| `find-pm-row.js` | 在 ASAR 里定位插件市场相关代码行 |
| `plugin-market.zh.md` | DSH 插件市场索引格式的中文笔记 |

## 已知限制

- 只支持 npm 源；`source.type: "git"` 未实现（GitHub 仓库包若已发布到 registry 可直接用）。
- 插件标题默认用包名，未从包内读取本地化标题；图标不生成。
- 不校验内网是否真的同步到了包——可在内网执行 `npm view <pkg> version --registry <内网>` 抽查。
- 没有本地台账：依赖闭包是否暖过无法离线核对，只能在线跑 `check-closure`（或直接重跑 `install`）。
- 不保留 tarball 副本：源站 storage 是唯一事实来源；上游删版后本地无法还原，只能回源重拉。
- 只缓存「被请求过」的字节：postinstall 下载的三方资源不在缓存范围内（见上文 npm 一节）。
