# x-post-watch

X（推特）指定账号的**定时自动抓取**仓库。与 `x-post-relay` 是同一套采集逻辑，独立成库用来验证
「GitHub Actions 自己的 `schedule` 能否可靠地按时自动触发」，不依赖任何本机计划任务。

- 监控：`justinsuntron`（孙宇晨）、`elonmusk`（埃隆·马斯克）
- 采集频率：每天 3 次（中国时间 **03:00 / 08:00 / 21:00**，cron 见 workflow）
- 数据源：公共 RSSHub 实例的 `/twitter/user/:id`，多实例重试 + Nitter 兜底
- 翻译：**不在本仓库做**，由本机 `x-watch.mjs` 用本地 Qwen 模型翻译后推送 Server酱

## 数据流

```
GitHub Actions（本仓库，每天 3 次：03:00 / 08:00 / 21:00）
   └─ collect.mjs → RSSHub /twitter/user/:id
        ├─ data/tweets.json      程序接口（最近 600 条，滚动）
        ├─ archive/YYYY-MM-DD.txt 按天归档（英文原文，永久）
        └─ 自动 commit 回本仓库
                │
                ▼
本机 x-watch.mjs（每天 3 次推送）
   ├─ 拉本仓库 data/tweets.json（多出口故障转移 + 缓存绕行）
   ├─ 本地 Qwen3.8-27B 逐条译中文
   ├─ archive-zh/ 中文归档 → 推回本仓库
   └─ Server酱 → 微信（全文，超长自动分条）
```

## 文件

| 文件 | 说明 |
|---|---|
| `collect.mjs` | 采集脚本（零依赖 Node 20+）：多实例重试 + 二次转义 HTML 解析 + 并集合并 + 漏帖缺口检测 |
| `.github/workflows/collect.yml` | 每天 3 次（03:00/08:00/21:00）；失败标红；每次提交心跳防 60 天停用；支持 `backfill` 手动回填 |
| `data/tweets.json` | 程序接口：最近 600 条，滚动覆盖 |
| `archive/YYYY-MM-DD.txt` | 按天归档（英文），只增不改 |
| `archive-zh/YYYY-MM-DD.txt` | 按天归档（中文），由本机翻译后推回 |

## 手动触发

```bash
gh workflow run collect.yml -R alexking9900/x-post-watch
gh workflow run collect.yml -R alexking9900/x-post-watch -f backfill=true
gh run list -R alexking9900/x-post-watch --limit 10
```

## 观察定时是否生效

```bash
# 只看 schedule 触发的运行
gh run list -R alexking9900/x-post-watch --limit 30 --json event,createdAt,conclusion \
  --jq '.[] | select(.event=="schedule") | "\(.createdAt) \(.conclusion)"'
```

**已知现象**：新建仓库/新工作流的 `schedule` 有激活延迟（实测 `x-post-relay` 从建库到第一次
`schedule` 成功触发约 12 小时），激活后延迟约 7–15 分钟。所以「刚建好没跑」不等于「不会跑」。

## 已知限制

- 依赖公共 RSSHub 实例的 Twitter 路由；实例限流时工作流会失败（标红可见）。
- RSSHub 单次只回最近约 5 条，所以必须高频跑；间隔拉大会漏帖。
- 本仓库不做翻译（本地模型无法从 Actions 访问），中文归档与微信推送由本机完成。
- 仓库只含公开推文数据，不含任何凭证。
