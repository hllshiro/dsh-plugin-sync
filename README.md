# deepseek-plugin-sync

把联网侧 Verdaccio 上的 DSH 插件，整理成「内网插件市场」可用的两样东西：

1. **暖缓存**：插件及其依赖闭包的 tarball 都已被请求过，落在源 Verdaccio 的 storage 里；
   内网 registry 靠“服务数据增量同步”保持一致（本仓库不存 tarball，也不发布公共库）；
2. `index.json` — 符合 DSH format 1 的插件索引，托管到内网 HTTP 后即可在 DSH「发现」页添加。

本目录就是完整项目，可直接 `git push` 到内网 Git 服务器。

## 目录

| 文件 | 说明 |
|---|---|
| `mirror.config.json` | 环境配置（源/目标 registry、DSH 版本、策略），手工维护 |
| `plugins.json` | 插件清单（当前版本 + `seen` 审计），由命令维护 |
| `index.json` | **交付物**，`build` 生成并自检，不要手改 |
| `dsh-mirror.mjs` | 工具本体（Node ≥ 22，无第三方依赖） |
| `tools/` | 辅助脚本：闭包核对、ASAR 读取、索引格式参考 |

## 快速开始

```bash
node dsh-mirror.mjs init --source http://192.168.2.8:4873/ \
                         --target http://<内网>/repository/npm-dsh/ \
                         --dsh 0.2.2-rc.5

node dsh-mirror.mjs install dsh-rewind-plugin      # 取 dist-tags.latest
node dsh-mirror.mjs install dsh-n8n-plugin@0.4.0   # 钉版本
node dsh-mirror.mjs list --check                   # 与上游 latest 比对
node dsh-mirror.mjs update                         # 推进指针（--check 只比对不写）
node dsh-mirror.mjs build                          # 生成 index.json 并自检
```

`install` 会对 `dependencies` + `optionalDependencies` 逐个暖一遍（GET 触发源 Verdaccio 落盘，字节算完校验收据即丢弃；`--no-deps` 只暖插件本体）。暖缓存不按任何本地状态短路——每次都真的发请求，由源站自己判断“有就本地返回、没有就回源补”。

## 版本指针规则

`update` 只认 `dist-tags.latest`，不按“版本号最大”猜：

- `latest` 比清单版本新 → 暖新版本、更新指针；
- `latest` 回退（低于清单版本）→ 默认只告警、不降级（`allowDowngrade` 打开才动）；
- 新版 `engines.dsh` 与 `dshVersion` 不兼容 → 保留旧指针，提示最高兼容版；
- 预发布版本默认跳过（`allowPrerelease` 打开才允许）；
- 相等 → no-op（不碰 tarball）。

## 配置字段

```json
{
  "sourceRegistry": "http://192.168.2.8:4873/",
  "targetRegistry": "http://<内网>/repository/npm-dsh/",
  "dshVersion": "0.2.2-rc.5",
  "history": 1,
  "allowPrerelease": false,
  "allowDowngrade": false,
  "indexTitle": { "en": "Intranet plugins", "zh": "内网插件" },
  "indexDescription": { "en": "Synced from upstream registry", "zh": "从上游注册表同步" },
  "paths": { "manifest": "plugins.json", "out": "." }
}
```

- `history: 1` 每包只列出当前版本；改 `"all"` 后索引会列出 `seen` 里的所有版本。
- `targetRegistry` 会写进索引的 `source.registry`——DSH 安装时优先问它，所以必须是内网可访问的 registry 地址。
- `paths.out` 默认 `.`，即 `index.json` 生成在项目根目录。

## 发布到内网

1. **registry 数据**：把外网 Verdaccio 的数据增量同步到内网 Verdaccio（两台同构服务，storage + `.verdaccio-db.json`）。
   工具已把需要的 tarball 暖进源站 storage，同步过去就是完整数据。
   插件源必须保留完整 packument（含 `dsh.bundle` 字段），因此**不要**用会重建元数据的 Nexus npm proxy 当插件源。
2. **索引**：`git push` 本仓库到内网 Git，用它的 raw 地址当索引源，例如
   `http://<内网 git>/<owner>/<repo>/raw/branch/main/index.json`。
   DSH 要求索引 URL：直连 2xx、**不得 301/302**、UTF-8、不带凭据和 `#`。
3. **DSH 侧**：插件 → 实验性插件 → 打开「自定义插件索引」→ 发现 → 添加索引源 URL。

## 日常同步流程

```bash
node dsh-mirror.mjs update --check        # 先看有没有新版本
node dsh-mirror.mjs update                # 有则推进（暖新版本 + 依赖闭包）
node dsh-mirror.mjs build                 # 重建 index.json
git add -A && git commit -m "sync plugins" && git push
```

内网拉取仓库后，`index.json` 即为最新；registry 数据按第 1 步同步。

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
