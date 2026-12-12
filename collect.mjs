#!/usr/bin/env node
/**
 * collect.mjs —— 在 GitHub Actions 的境外网络里抓取 X 指定账号的最新帖子，落盘 data/tweets.json
 *
 * 为什么在 GitHub 上跑：本机（国内）直连 x.com / api.x.com 全部被墙，RSSHub 公共实例
 * 从本机访问还带速率限制。Actions runner 是境外 IP，可以访问更多源，且不受本地网络影响。
 * 抓到的数据由本地 x-watch.mjs 拉取 → 本地大模型翻译 → Server酱推送。
 *
 * 数据源优先顺序（任一成功即可，多个成功则取并集）：
 *   1) RSSHub 公共实例 /twitter/user/:id   —— 实测国内也可用，境外更宽松
 *   2) Nitter 实例 RSS（境外 IP 下更可能活着）
 * 用法：
 *   node collect.mjs                    # 抓全部 handle 并更新 data/tweets.json
 *   node collect.mjs --handle xxx       # 只抓指定 handle
 *   node collect.mjs --dry              # 只打印，不写文件
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'tweets.json');
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const HANDLES = opt('--handle', 'justinsuntron,elonmusk').split(',').map((s) => s.trim()).filter(Boolean);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const KEEP = 600; // 两个账号、每天 8 次采集，600 条约覆盖最近 5-7 天
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 2026-12-12：公共实例大多没配 Twitter token，/twitter/user 会 503/403/404（实测 GitHub runner 上全部失败）。
// 实测 hub.slarker.me 可用（返回最近 5 条），放最前；其余保留作兜底。
// 以后某实例挂了，可不动代码，用仓库变量 RSSHUB_BASES（逗号分隔）覆盖。
const RSSHUB_BASES = (process.env.RSSHUB_BASES || [
  'https://hub.slarker.me',
  'https://rsshub.bestblogs.dev',
  'https://rsshub.ktachibana.party',
  'https://rsshub.rssforever.com',
  'https://rsshub.liumingye.cn',
  'https://rsshub.app',
].join(',')).split(',').map((s) => s.trim()).filter(Boolean);

const NITTER_BASES = [
  'https://nitter.net',
  'https://nitter.poast.org',
  'https://xcancel.com',
  'https://nitter.privacydev.net',
  'https://nitter.tiekoetter.com',
];

// ---------------------------------------------------------------- 解析
function xmlTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`));
  if (!m) return '';
  let v = m[1];
  const cd = v.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  return (cd ? cd[1] : v).trim();
}
function decodeEnt(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'").replace(/&apos;/g, "'")
    .replace(/&mdash;/g, '—').replace(/&hellip;/g, '…')
    .replace(/&ldquo;|&rdquo;/g, '"').replace(/&lsquo;|&rsquo;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(Number(d)); } catch { return _; } })
    .replace(/&amp;/g, '&'); // 放最后：处理 &amp;lt; 这类二次转义
}
function stripHtml(s) {
  if (!s) return '';
  // RSSHub 的 description 是二次转义 HTML：先解实体，再剥标签，最后再解一次残留实体
  let t = decodeEnt(String(s));
  t = t
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n')
    .replace(/<img[^>]*?alt="([^"]*)"[^>]*>/gi, '$1')
    .replace(/<[^>]+>/g, '');
  t = decodeEnt(t);
  return t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function splitDesc(html) {
  const raw = decodeEnt(String(html || ''));
  const parts = raw.split(/\s*<hr[^>]*>\s*/);
  let main = parts[0] || '';
  const rest = parts.slice(1).join(' ');
  let quoteAuthor = '', quoteText = '';
  if (rest) {
    const qm = rest.match(/<div[^>]*class="[^"]*rsshub-quote[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    let inner = qm ? qm[1] : rest;
    inner = inner.replace(/<small>[\s\S]*?<\/small>/gi, '').replace(/<img[^>]*>/gi, '');
    const cm = inner.match(/^\s*([^:：\n]{1,40})[:：]\s*([\s\S]*)$/);
    if (cm) { quoteAuthor = stripHtml(cm[1]); quoteText = stripHtml(cm[2]); }
    else quoteText = stripHtml(inner);
  }
  const mediaCount = (main.match(/<img[^>]+(?:pbs\.twimg\.com|ton\.twitter\.com)/gi) || []).length
    + (main.match(/<video[^>]*/gi) || []).length;
  return { text: stripHtml(main), quoteAuthor, quoteText, mediaCount };
}

function parseRss(xml, handle) {
  const items = xml.match(/<item>([\s\S]*?)<\/item>/g) || [];
  return items.map((b) => {
    const link = xmlTag(b, 'link');
    const idm = link.match(/\/status\/(\d+)/);
    const d = splitDesc(xmlTag(b, 'description'));
    const pub = xmlTag(b, 'pubDate');
    let text = d.text;
    // nitter 的 description 是纯文本正文，title 通常为 "RT by @x:" 或正文
    if (!text) text = stripHtml(xmlTag(b, 'title'));
    const creator = xmlTag(b, 'dc:creator').replace(/^@/, '') || handle;
    return {
      id: idm ? idm[1] : (xmlTag(b, 'guid') || link),
      handle,
      author: creator,
      link,
      publishedAt: pub ? new Date(pub).getTime() : Date.now(),
      text,
      quoteAuthor: d.quoteAuthor,
      quoteText: d.quoteText,
      mediaCount: d.mediaCount,
    };
  }).filter((t) => t.id && t.link);
}

// ---------------------------------------------------------------- 抓取
async function tryUrl(name, url, handle, timeoutMs = 20000) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/rss+xml,application/xml,text/xml,*/*', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await r.text();
    if (r.status !== 200) { console.log(`  ✗ ${name} HTTP ${r.status} (${Date.now() - t0}ms)`); return { ok: false, name, status: r.status }; }
    if (!/<rss|<feed/i.test(text)) {
      const e = (text.match(/Error Message:\s*`?([^`<]{0,70})/) || [])[1] || '非 RSS 响应';
      console.log(`  ✗ ${name} 非RSS：${e.trim()} (${Date.now() - t0}ms)`);
      return { ok: false, name, status: r.status, note: e.trim() };
    }
    const tweets = parseRss(text, handle);
    console.log(`  ✓ ${name} ${tweets.length} 条 (${Date.now() - t0}ms)`);
    return { ok: true, name, tweets };
  } catch (e) {
    const msg = (e.cause && (e.cause.code || e.cause.message)) || e.message;
    console.log(`  ✗ ${name} ${msg} (${Date.now() - t0}ms)`);
    return { ok: false, name, note: msg };
  }
}

async function collectFor(handle) {
  const results = [];
  const tweets = new Map();
  const srcStats = [];
  for (const base of RSSHUB_BASES) {
    const r = await tryUrl(`rsshub:${base.replace(/^https?:\/\//, '')}`, `${base}/twitter/user/${encodeURIComponent(handle)}`, handle, 30000);
    srcStats.push({ name: r.name, ok: r.ok, status: r.status || 0, note: r.note || '' });
    if (r.ok) { for (const t of r.tweets) tweets.set(t.id, t); results.push(r); break; } // 一个 RSSHub 成功就够
  }
  if (!results.length) {
    for (const base of RSSHUB_BASES.slice(0, 2)) {
      const r = await tryUrl(`rsshub-retry:${base.replace(/^https?:\/\//, '')}`, `${base}/twitter/user/${encodeURIComponent(handle)}`, handle, 45000);
      srcStats.push({ name: r.name, ok: r.ok, status: r.status || 0, note: r.note || '' });
      if (r.ok) { for (const t of r.tweets) tweets.set(t.id, t); results.push(r); break; }
    }
  }
  if (!results.length) {
    for (const base of NITTER_BASES) {
      const r = await tryUrl(`nitter:${base.replace(/^https?:\/\//, '')}`, `${base}/${encodeURIComponent(handle)}/rss`, handle);
      srcStats.push({ name: r.name, ok: r.ok, status: r.status || 0, note: r.note || '' });
      if (r.ok) { for (const t of r.tweets) tweets.set(t.id, t); results.push(r); break; }
    }
  }
  console.log(`  => @${handle} 合计 ${tweets.size} 条（成功源：${results.map((r) => r.name).join(', ') || '无'}）`);
  return { tweets: [...tweets.values()], srcStats };
}

// ---------------------------------------------------------------- 按天 txt 归档
// 每天一个 archive/YYYY-MM-DD.txt（中国时间分天，只增不改最近两天，历史文件不动）。
// 这是给人翻的归档；data/tweets.json 是给程序读的滚动接口，两者用途不同。
const ARCH_DIR = path.join(__dirname, 'archive');
const pad2 = (n) => String(n).padStart(2, '0');
function dateKey(ms) { const d = new Date(ms + 8 * 3600 * 1000); return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`; }
function clock(ms) { const d = new Date(ms + 8 * 3600 * 1000); return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`; }

function renderEntry(t) {
  const out = [];
  out.push(`--- ${clock(t.publishedAt)}  @${t.handle}  id=${t.id} ${'-'.repeat(Math.max(4, 36 - String(t.handle).length))}`);
  const text = (t.text || '').trim() || '（无正文，可能是纯图片/视频帖）';
  out.push(text);
  if (t.quoteText) {
    out.push('');
    out.push(`[引用 @${t.quoteAuthor || '?'}] ${String(t.quoteText).replace(/\n+/g, ' ').slice(0, 500)}`);
  }
  if (t.mediaCount) out.push(`[媒体] ${t.mediaCount} 个`);
  out.push(`[链接] ${t.link}`);
  out.push('');
  return out.join('\n');
}

function renderDay(date, dayTweets) {
  const head = [
    `========== ${date}  X 帖子归档（中国时间 Asia/Shanghai）==========`,
    `账号：${HANDLES.map((h) => '@' + h).join('、')}　共 ${dayTweets.length} 条`,
    `生成：${new Date().toISOString()}　（由 GitHub Actions 每小时采集，按帖子发布时间分天）`,
    '',
  ];
  return head.join('\n') + dayTweets.map(renderEntry).join('\n');
}

function writeDailyArchives(all, newlyAdded, backfill = false) {
  fs.mkdirSync(ARCH_DIR, { recursive: true });
  // 常规只重写"本轮有新帖"的那几天；--backfill 时把 tweets.json 里所有日期都重建一遍
  const dates = backfill
    ? [...new Set(all.map((t) => dateKey(t.publishedAt)))].sort()
    : [...new Set(newlyAdded.map((t) => dateKey(t.publishedAt)))].sort();
  for (const date of dates) {
    const dayTweets = all.filter((t) => dateKey(t.publishedAt) === date).sort((a, b) => a.publishedAt - b.publishedAt);
    if (!dayTweets.length) continue;
    const file = path.join(ARCH_DIR, `${date}.txt`);
    const content = renderDay(date, dayTweets);
    // 最近两天的文件每次都重建（保证时间有序、可补漏）；更早的文件只在不存在或回填时写入
    const isRecent = (Date.now() - new Date(date + 'T00:00:00+08:00').getTime()) < 3 * 24 * 3600 * 1000;
    if (backfill || isRecent || !fs.existsSync(file)) {
      fs.writeFileSync(file, content, 'utf8');
      console.log(`归档 archive/${date}.txt（${dayTweets.length} 条${isRecent ? '，重建' : '，新建'}）`);
    } else {
      console.log(`跳过 archive/${date}.txt（历史文件不覆盖）`);
    }
  }
}

// ---------------------------------------------------------------- 主流程
function loadData() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return { tweets: [], meta: {} }; }
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const data = loadData();
  const byId = new Map((data.tweets || []).map((t) => [t.id, t]));
  const before = byId.size;

  const srcStats = [];
  let okAny = false;
  let added = 0;
  const gapHandles = [];
  const newlyAdded = [];

  for (const handle of HANDLES) {
    console.log(`\n@${handle}`);
    const { tweets, srcStats: ss } = await collectFor(handle);
    srcStats.push(...ss);
    if (tweets.length) okAny = true;

    // 缺口检测：RSSHub 单次只回最近约 5 条。若整页都是没见过的帖，
    // 说明两轮采集之间他发的帖子可能超过一页，更早的几条已漏掉。
    const fresh = tweets.filter((t) => !byId.has(t.id)).length;
    if (tweets.length >= 5 && fresh === tweets.length) {
      gapHandles.push({ handle, fetched: tweets.length });
      console.log(`  ⚠ 整页 ${tweets.length} 条全是新帖，可能存在漏帖缺口`);
    }

    for (const t of tweets) {
      const old = byId.get(t.id);
      if (old) {
        // 已存在：以本次解析结果为准（解析器可能已修好），只在新值为空时回退到旧值
        const merged = { ...old, ...t, firstSeenAt: old.firstSeenAt || Date.now() };
        if (!(merged.text || '').trim()) merged.text = old.text || '';
        if (!(merged.quoteText || '').trim()) merged.quoteText = old.quoteText || '';
        byId.set(t.id, merged);
      } else {
        t.firstSeenAt = Date.now();
        byId.set(t.id, t);
        newlyAdded.push(t);
        added++;
      }
    }
    await sleep(1500);
  }

  const all = [...byId.values()].sort((a, b) => b.publishedAt - a.publishedAt).slice(0, KEEP);
  const out = {
    handles: HANDLES,
    updatedAt: new Date().toISOString(),
    meta: {
      lastRun: new Date().toISOString(),
      addedThisRun: added,
      totalTweets: all.length,
      sources: srcStats,
      possibleGap: gapHandles.length > 0,
      gapDetail: gapHandles,
      runs: ((data.meta && data.meta.runs) || 0) + 1,
    },
    tweets: all,
  };

  if (has('--dry')) {
    console.log('\n--- dry-run，前 3 条 ---');
    for (const t of all.slice(0, 3)) console.log(`${new Date(t.publishedAt).toISOString()} ${t.link}\n  ${(t.text || '').slice(0, 120)}`);
    return;
  }
  fs.writeFileSync(DATA_FILE, JSON.stringify(out, null, 2), 'utf8');
  console.log(`\n已写入 ${DATA_FILE}：新增 ${added}，总计 ${all.length}（原 ${before}）`);
  writeDailyArchives(all, newlyAdded, has('--backfill') || process.env.ARCHIVE_BACKFILL === 'true');
  if (!okAny) {
    console.error('所有数据源都失败，本文件未包含新数据。');
    process.exit(1);
  }
}

main().catch((e) => { console.error('fatal:', e && e.stack || e); process.exit(1); });
