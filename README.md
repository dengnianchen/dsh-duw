# 磁盘空间 · @dyapple/dsh-duw

把 [duw](https://github.com/dengnianchen/duw)（disk usage, web）迁移成 DSH 插件：右侧栏多一个**磁盘空间**标签页，太阳图看目录占用，点扇区逐层下钻；同时把同一份索引暴露成 `duw_scan` / `duw_list` / `duw_status` 三个 Agent 工具。

不再是独立的 Python HTTP 服务：扫描引擎用 Node 重写进宿主，页面用 React 重写进客户端，不再占端口、不用起后台进程。

![太阳图与子目录列表](docs/preview.svg)

## 为什么

`duw` 原来是一个自带页面的 Python 小服务器：单文件、并行扫描、`st_blocks` 口径、合并缓存。它对 DSH 用户最有用的是"现在哪个目录把盘吃满了"这件事，而这正好是右侧栏该回答的问题。

迁移时保留了三件真正让它好用的事：

- **一切数字都是切片**。首次扫描建一棵内存树，之后每次下钻都是这棵树的切片，不需要重新读盘。
- **合并森林**。所有扫描结果按绝对路径合并成一片森林：分析上层目录会复用下层已扫过的子树；重扫下层会把新总量向所有已扫描的祖先传播。
- **和 `du` 对齐的口径**。大小是磁盘分配（`st_blocks * 512`），不是表观大小；符号链接从不跟随、也不计数。

## 安装

插件页 → **添加插件**，填入：

```
github:dengnianchen/dsh-duw#v0.1.0-alpha.1
```

或者让 Agent 装同一个规格：

```text
plugin_manager action=install_bundle target=github:dengnianchen/dsh-duw#v0.1.0-alpha.1
```

要求：DSH `0.2.2-rc.3` 或兼容版本，Node ≥ 20。

## 用法

1. 打开任意会话，展开右侧栏，切到 **开始**；
2. 点 **磁盘空间**（副标题"太阳图看目录占用，逐层下钻"）；
3. 标签页里：顶部是可点击的面包屑，点当前路径末段可直接编辑路径；点扇区或子目录行进入下一层，点圆心或 **↑** 返回上一级，**↻** 重新扫描当前目录。

首次打开时，如果本机跑过 duw（`~/.cache/duw/tree.json.gz` 存在），索引会**免费导入**，不需要重扫；否则从 `$HOME` 开始显示"尚未分析"，点 **立即分析** 走一次并行扫描。

右侧列表按 duw 的规则收敛：子目录 ≤10 个全列，否则列出所有 ≥1 GiB 的，再用最大的小目录补到 10 个，其余折叠成 `(其他)`；文件 ≤20 个全列，否则列出所有 ≥100 MiB 的，再补到 10 个，其余折叠成 `(others)`。

## Agent 工具

三个工具和页面读写同一份索引，操作只实现一次（页面走 `/dsh-duw/*` 路由，工具直接调引擎方法）。

| 工具 | 参数 | 返回 |
|---|---|---|
| `duw_scan` | `path`（必填）、`rebuild`、`waitSeconds`（0–120，默认 30） | `status`/`done`/`cached`、`sizeText`、`fileCount`（递归文件数）、`dirCount`（下层目录数）、`top`（最大 8 个子目录）；`done: false` 表示仍在扫描 |
| `duw_list` | `path`（必填）、`limit`（1–200，默认 20） | 已索引时给出 `dirs`（子目录递归大小与占比）、`dirCount`（直属子目录数）、`fileCount`（递归文件数）、`directFiles`；未索引时 `indexed: false` 并提示先扫描 |
| `duw_status` | 无 | `status`/`root`、`sizeText`、`fileCount`、`dirCount`、`cache`（节点数/路径/载入时间）、`currentRoot` |

典型用法：`duw_scan /data` → `duw_list /data` 看哪个子目录最大 → 继续 `duw_list` 下钻。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖 `duw` 行的 `config`（整体替换，插件补齐缺失项）：

| 键 | 默认 | 说明 |
|---|---|---|
| `dataDir` | `<DSH_HOME>/duw` | 索引目录 |
| `cachePath` | `<dataDir>/tree.json.gz` | 索引文件覆盖项 |
| `defaultRoot` | `$HOME` | 没有记住上次路径时打开的目录 |
| `concurrency` | `64` | 并行遍历的目录数，1–256 |
| `importLegacy` | `true` | 自己没有索引时，从 `~/.cache/duw/tree.json.gz` 导入一次 |
| `maxDepth` | `8` | 页面能请求的最深环数，1–8 |

```yaml
- id: duw
  name: "@dyapple/dsh-duw"
  config:
    defaultRoot: /data
    concurrency: 128
```

## 索引与缓存

- 扫描结果按绝对路径合并成一片森林，只持久化每棵树的根；载入时自底向上重算总量。
- 缓存是单个 gzip JSON（`<DSH_HOME>/duw/tree.json.gz`），写完先用临时文件再 `rename`，写失败不影响已完成的扫描。
- 旧 duw 缓存只读导入、**不删除**——duw 自己还要用它。
- 大小口径与 `du` 一致：`st_blocks * 512`；伪文件系统（procfs/sysfs）分配的块为 0，因此不会被算成几百 TiB。
- 符号链接既不跟随也不计数，与 `du -P` 一致。
- 硬链接按出现次数重复计数（与不带 `-l` 的 `du` 相同）。

## 与 duw.py 的对应关系

| duw.py | 这里 |
|---|---|
| `scan_dir` / `scan_self` / `parallel_scan` | `lib/engine.mjs` 的单队列并行遍历（worker 数 = `concurrency`） |
| `build_tree_reuse`（只复用顶层） | 每个目录都检查并复用已索引子树 |
| `view_node` / `list_files` | 同名逻辑的原样移植（300 子节点 / 8000 节点预算） |
| `NODES` / `merge_subtree` / `recompute_up` | `Map` + 相同的合并与向上传播 |
| `tree.json.gz` | 同格式，字段改为 camelCase；可从旧缓存转换 |
| `PAGE`（HTML + 原生 JS） | `client.js` 的 React 组件（太阳图弧线、面包屑、折叠规则一致） |
| `/api/status`、`/api/subtree`… | `/dsh-duw/status`、`/dsh-duw/subtree`…（同源、走 DSH 会话鉴权） |
| 独立 HTTP 服务、`--host/--port`、CLI | 不再需要；宿主就是服务 |

## 限制

- 同一时间只跑一个扫描；新的扫描请求会返回 busy，等当前扫描结束。
- 森林常驻内存，节点数直接对应内存占用（百万级目录是几百 MB 量级）；索引文件越大，首次载入越慢。
- 扫描没有取消按钮。
- 页面只读：不删除、不移动任何文件。
- 路径校验只看"是否是目录"；没有额外的根目录白名单——它和 bash 工具一样，读的是宿主能读到的路径。

## 开发

源码直接可运行，无构建步骤：

```
index.js        宿主：路由、工具、生命周期
lib/engine.mjs  扫描引擎（不依赖 DSH）
client.js       客户端：右侧栏标签页
locale/         显示元数据（zh / en）
docs/           插件详情页的单图文档
```

沙箱联调（不要重启主 DSH）：

```sh
SB=/home/dengnianchen/projects/test/dsh-sandbox
cd "$SB" && DSH_HOME="$SB" dsh plugin --profile web install /home/dengnianchen/projects/dsh-plugins-dev/dsh-duw
# 再把 @dyapple/dsh-duw 加进 profiles/web/package.json 的 dsh.profile.bundles，
# 并在 cordis.patch.yml 末尾加一行 - id: duw / name: "@dyapple/dsh-duw" / config: {}
# 重启 3098 宿主后生效
```

发版前检查：`node --check index.js client.js lib/engine.mjs`，并确认右侧栏标签页、扫描、下钻、重启后状态都符合预期。

## License

MIT
