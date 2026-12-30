/*! 瞭望台 watchtower · 监视来源与收件箱模型。
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createHash, randomBytes } from "node:crypto";
import { assertPublicUrl } from "./url.ts";
import { httpGetOnce } from "./http.ts";
export type WatchType = "rss" | "github" | "web";
export type Watch = { id: string; name: string; type: WatchType; target: string; enabled: boolean; baselineDone: boolean; lastChecked: string | null; lastHash: string; lastError: string; lastCount: number; entriesSeen: string[]; createdAt: string };
export type InboxItem = { id: string; watchId: string; watchName: string; type: WatchType; title: string; url: string; summary: string; at: string; read: boolean };
type Data = { schemaVersion: 1; revision: number; watches: Watch[]; inbox: InboxItem[] };
export class WatchError extends Error { code: "invalid" | "not_found" | "limit" | "network"; constructor(code: WatchError["code"], msg: string) { super(msg); this.code = code; this.name = "WatchError"; } }
type FeedEntry = { key: string; title: string; url: string; summary: string; at: string };
type Fetcher = (url: string) => Promise<{ text: string; contentType: string }>;
const MAX_BODY = 2 * 1024 * 1024;
const HIDDEN_RE = /[\u200B\u2060\uFEFF\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu;

/** ASCII-only case-insensitive indexOf that never shifts string indices (unlike toLowerCase on some Unicode). */
function indexOfAscii(haystack: string, needle: string, from = 0): number {
  const n = needle.length;
  const limit = haystack.length - n;
  for (let i = Math.max(0, from); i <= limit; i++) {
    let ok = true;
    for (let j = 0; j < n; j++) {
      let c = haystack.charCodeAt(i + j);
      if (c >= 65 && c <= 90) c += 32;
      if (c !== needle.charCodeAt(j)) { ok = false; break; }
    }
    if (ok) return i;
  }
  return -1;
}

/** Linear-time HTML/XML text extraction: strips tags, drops script/style contents, decodes common entities. */
function stripTags(s: string): string {
  let out = "";
  let cursor = 0;
  let skipping: string | null = null;
  while (cursor < s.length) {
    const lt = s.indexOf("<", cursor);
    if (lt < 0) { if (!skipping) out += s.slice(cursor); break; }
    if (!skipping) out += s.slice(cursor, lt);
    const gt = s.indexOf(">", lt + 1);
    if (gt < 0) { if (!skipping) out += s.slice(lt); break; }
    const inner = s.slice(lt + 1, gt).trim();
    const match = /^(\/?)([a-zA-Z][a-zA-Z0-9:-]*)/.exec(inner);
    if (skipping) {
      if (match && match[1] === "/" && match[2].toLowerCase() === skipping) skipping = null;
    } else if (match) {
      const name = match[2].toLowerCase();
      if (match[1] !== "/" && (name === "script" || name === "style") && !/\/\s*$/.test(inner)) skipping = name;
      else out += " ";
    }
    cursor = gt + 1;
  }
  return out
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"').replace(/&#39;/g, "'").replace(HIDDEN_RE, "")
    .replace(/\s+/g, " ").trim();
}

function clean(v: unknown, max: number) { return typeof v === "string" ? Array.from(v.trim()).slice(0, max).join("") : ""; }
function newId(p: string) { return p + "_" + randomBytes(6).toString("hex"); }

/** Decode all CDATA sections in linear time (no quadratic regex on unclosed CDATA). */
function decodeCdata(s: string): string {
  let out = "";
  let cursor = 0;
  for (;;) {
    const start = s.indexOf("<![CDATA[", cursor);
    if (start < 0) { out += s.slice(cursor); break; }
    out += s.slice(cursor, start);
    const end = s.indexOf("]]>", start + 9);
    if (end < 0) { out += s.slice(start + 9); break; }
    out += s.slice(start + 9, end);
    cursor = end + 3;
  }
  return out;
}

/** Find a matching close tag starting at `from`; returns start index of `</tag` or -1. */
function findCloseTag(xml: string, tag: string, from: number): number {
  let cursor = from;
  while (cursor < xml.length) {
    const close = indexOfAscii(xml, `</${tag}`, cursor);
    if (close < 0) return -1;
    const boundary = xml[close + tag.length + 2];
    if (boundary !== undefined && !/[\s>]/.test(boundary)) { cursor = close + 2; continue; }
    return close;
  }
  return -1;
}

/** Extract text inside the first <tag ...>...</tag> in `block` with a linear scan. */
function tagText(block: string, tag: string): string {
  let cursor = 0;
  while (cursor < block.length) {
    const start = indexOfAscii(block, `<${tag}`, cursor);
    if (start < 0) return "";
    const boundary = block[start + tag.length + 1];
    if (boundary !== undefined && !/[\s/>]/.test(boundary)) { cursor = start + tag.length + 1; continue; }
    const gt = block.indexOf(">", start + tag.length + 1);
    if (gt < 0) return "";
    if (block[gt - 1] === "/") { cursor = gt + 1; continue; }
    const close = findCloseTag(block, tag, gt + 1);
    if (close < 0) return "";
    return block.slice(gt + 1, close);
  }
  return "";
}

/** Extract href from the first <link ...> tag in an Atom entry without unbounded regex backtracking. */
function atomLink(block: string): string {
  let cursor = 0;
  while (cursor < block.length) {
    const start = indexOfAscii(block, "<link", cursor);
    if (start < 0) return "";
    const boundary = block[start + 5];
    if (boundary !== undefined && !/[\s/>]/.test(boundary)) { cursor = start + 5; continue; }
    const gt = block.indexOf(">", start + 5);
    if (gt < 0) return "";
    if (gt - start > 4096) { cursor = gt + 1; continue; }
    const tag = block.slice(start, gt + 1);
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (href) return href;
    cursor = gt + 1;
  }
  return "";
}

/** Walk complete <tag>...</tag> blocks in linear time; stops (and never rescans) when a close tag is missing. */
function eachBlock(xml: string, tag: string, limit: number, visit: (body: string) => void): void {
  let cursor = 0;
  let count = 0;
  while (count < limit) {
    const start = indexOfAscii(xml, `<${tag}`, cursor);
    if (start < 0) break;
    const boundary = xml[start + tag.length + 1];
    if (boundary !== undefined && !/[\s/>]/.test(boundary)) { cursor = start + tag.length + 1; continue; }
    const gt = xml.indexOf(">", start + tag.length + 1);
    if (gt < 0) break;
    if (xml[gt - 1] === "/") { cursor = gt + 1; continue; }
    const close = findCloseTag(xml, tag, gt + 1);
    if (close < 0) break; // no later block can be complete either
    const closeEnd = xml.indexOf(">", close + tag.length + 2);
    if (closeEnd < 0) break;
    const body = xml.slice(gt + 1, close);
    cursor = closeEnd + 1;
    count++;
    visit(body);
  }
}

async function fetchPublic(url: string): Promise<{ text: string; contentType: string }> {
  let current = (await assertPublicUrl(url)).href;
  const deadline = Date.now() + 12000;
  for (let hop = 0; hop < 4; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new WatchError("network", "请求超时（12 秒）。");
    let res: Awaited<ReturnType<typeof httpGetOnce>>;
    try {
      res = await httpGetOnce(current, {
        timeoutMs: remaining,
        maxBytes: MAX_BODY,
        headers: {
          "User-Agent": "WhaleLife-Watchtower/0.1",
          Accept: "application/rss+xml, application/atom+xml, application/json, text/html;q=0.9, */*;q=0.5",
          "Accept-Encoding": "identity",
        },
      });
    } catch (e: any) {
      if (e?.code === "ESSRF") throw new WatchError("network", e.message || "只能访问公开网页，这个域名解析到了本机或局域网地址。");
      if (e?.code === "ETIMEDOUT") throw new WatchError("network", "请求超时（12 秒）。");
      if (e?.code === "ELIMIT") throw new WatchError("limit", "返回内容超过 2MB，暂不处理。");
      if (e?.code === "EENCODING") throw new WatchError("network", "返回内容的压缩格式无法解码。");
      throw new WatchError("network", "无法访问该公开地址。");
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = String(res.headers["location"] || "");
      if (!loc) throw new WatchError("network", "服务器返回了空跳转。");
      if (hop === 3) throw new WatchError("network", "跳转次数过多。");
      try { current = (await assertPublicUrl(new URL(loc, current).href)).href; }
      catch (e: any) { throw new WatchError("network", e instanceof Error ? e.message : "跳转地址无效。"); }
      continue;
    }
    if (res.status < 200 || res.status >= 300) throw new WatchError("network", `公开页面返回 HTTP ${res.status}。`);
    return { text: res.body.toString("utf8"), contentType: String(res.headers["content-type"] || "").toLowerCase() };
  }
  throw new WatchError("network", "跳转次数过多。");
}

export function parseRss(xml: string, base = ""): FeedEntry[] {
  const out: FeedEntry[] = [];
  eachBlock(xml, "item", 100, (body) => {
    const title = stripTags(decodeCdata(tagText(body, "title")));
    const link = normalizeLink(stripTags(decodeCdata(tagText(body, "link"))), base);
    const key = stripTags(decodeCdata(tagText(body, "guid"))).slice(0, 300) || link || title;
    if (!key) return;
    const rawDate = stripTags(tagText(body, "pubDate"));
    const at = Number.isFinite(Date.parse(rawDate)) ? new Date(rawDate).toISOString() : "";
    out.push({ key, title: title || "未命名条目", url: link, summary: stripTags(decodeCdata(tagText(body, "description"))).slice(0, 300), at });
  });
  eachBlock(xml, "entry", 100, (body) => {
    const title = stripTags(decodeCdata(tagText(body, "title")));
    const link = normalizeLink(stripTags(decodeCdata(atomLink(body))), base);
    const key = stripTags(decodeCdata(tagText(body, "id"))).slice(0, 300) || link || title;
    if (!key) return;
    const rawDate = stripTags(tagText(body, "updated"));
    const at = Number.isFinite(Date.parse(rawDate)) ? new Date(rawDate).toISOString() : "";
    out.push({ key, title: title || "未命名条目", url: link, summary: stripTags(decodeCdata(tagText(body, "summary"))).slice(0, 300), at });
  });
  return out;
}

function normalizeLink(link: string, base: string) { const s = link.trim(); if (!s) return ""; try { const u = new URL(s, base || undefined); return u.protocol === "http:" || u.protocol === "https:" ? u.href : ""; } catch { return ""; } }
export function parseGithubReleases(json: string): FeedEntry[] {
  let arr: any; try { arr = JSON.parse(json); } catch { throw new WatchError("network", "GitHub 返回的不是有效 JSON。"); }
  if (!Array.isArray(arr)) throw new WatchError("network", "GitHub 返回了意外的数据格式。");
  return arr.slice(0, 100).map((r) => { const tag = clean(String(r?.tag_name ?? ""), 120); const name = clean(String(r?.name ?? ""), 200); const url = typeof r?.html_url === "string" && /^https:\/\/github\.com\//.test(r.html_url) ? r.html_url : ""; const at = typeof r?.published_at === "string" && Number.isFinite(Date.parse(r.published_at)) ? new Date(r.published_at).toISOString() : ""; const notes = clean(String(r?.body ?? "").replace(/[#*`>_\-\[\]()]/g, " ").replace(/\s+/g, " "), 300); return { key: tag || url || name, title: name ? `${name}${tag && name !== tag ? `（${tag}）` : ""}` : tag || "新版本", url, summary: notes, at }; }).filter((e) => e.key);
}
function githubTarget(input: string): string { const s = input.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\/+$/, ""); const m = /^([A-Za-z0-9_.-]{1,39})\/([A-Za-z0-9_.-]{1,100})(?:\/.*)?$/.exec(s); if (!m || m[1] === "." || m[1] === ".." || m[2] === "." || m[2] === "..") throw new WatchError("invalid", "GitHub 仓库格式应为 owner/repo，例如 WhaleLife/whalelife。"); return `${m[1]}/${m[2]}`; }
function pageHash(text: string) { const visible = stripTags(text); return createHash("sha256").update(visible).digest("hex"); }
function normalize(raw: any): Data {
  const watches: Watch[] = [], inbox: InboxItem[] = [], now = new Date().toISOString(), wIds = new Set<string>();
  if (raw && typeof raw === "object") {
    for (const x of Array.isArray(raw.watches) ? raw.watches : []) { if (!x || typeof x !== "object") continue; const type = x.type === "rss" || x.type === "github" || x.type === "web" ? x.type : null; if (!type) continue; const target = clean(x.target, 500); if (!target) continue; const id = typeof x.id === "string" && /^wt_[a-f0-9]{8,24}$/.test(x.id) ? x.id : newId("wt"); if (wIds.has(id)) continue; wIds.add(id); watches.push({ id, name: clean(x.name, 80) || target.slice(0, 40), type, target, enabled: x.enabled !== false, baselineDone: x.baselineDone === true, lastChecked: typeof x.lastChecked === "string" ? x.lastChecked : null, lastHash: clean(x.lastHash, 80), lastError: clean(x.lastError, 300), lastCount: Number.isFinite(x.lastCount) ? Math.max(0, x.lastCount) : 0, entriesSeen: Array.isArray(x.entriesSeen) ? x.entriesSeen.filter((s: any) => typeof s === "string").slice(-200) : [], createdAt: typeof x.createdAt === "string" ? x.createdAt : now }); if (watches.length >= 100) break; }
    for (const x of Array.isArray(raw.inbox) ? raw.inbox : []) { if (!x || typeof x !== "object") continue; const watchId = clean(x.watchId, 40); const title = clean(x.title, 240); if (!watchId || !title) continue; inbox.push({ id: typeof x.id === "string" && /^wtm_[a-f0-9]{8,24}$/.test(x.id) ? x.id : newId("wtm"), watchId, watchName: clean(x.watchName, 80), type: x.type === "rss" || x.type === "github" || x.type === "web" ? x.type : "web", title, url: normalizeLink(clean(x.url, 2048), ""), summary: clean(x.summary, 600), at: typeof x.at === "string" ? x.at : now, read: x.read === true }); if (inbox.length >= 500) break; }
  }
  return { schemaVersion: 1, revision: Number.isSafeInteger(raw?.revision) && raw.revision >= 0 ? raw.revision : 0, watches, inbox };
}
export class WatchStore {
  private storage: { load: () => Promise<unknown>; save: (d: Data) => Promise<void> }; private fetcher: Fetcher; private data: Data | null = null; private writes: Promise<unknown> = Promise.resolve();
  constructor(storage: { load: () => Promise<unknown>; save: (d: Data) => Promise<void> }, fetcher: Fetcher = fetchPublic) { this.storage = storage; this.fetcher = fetcher; }
  private async read() { if (!this.data) this.data = normalize(await this.storage.load()); return this.data; }
  private serial<T>(fn: () => Promise<T>): Promise<T> { const run = this.writes.then(fn, fn); this.writes = run.catch(() => {}); return run; }
  private async mutate(fn: (d: Data) => void) { return this.serial(async () => { const cur = await this.read(); const d = structuredClone(cur); d.revision = cur.revision + 1; fn(d); if (d.inbox.length > 500) d.inbox = d.inbox.slice(0, 500); await this.storage.save(d); this.data = d; return d; }); }
  async list(o: { unreadOnly?: boolean; limit?: number } = {}) {
    const d = await this.read(); const rawLimit = Number(o.limit ?? 50); const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50; const items = d.inbox.filter((i) => !o.unreadOnly || !i.read); return { watches: d.watches.map(({ entriesSeen, ...w }) => w), inbox: items.slice(0, limit), unread: d.inbox.filter((i) => !i.read).length, totalInbox: d.inbox.length };
  }
  async add(input: { name?: string; type?: string; target?: string }) {
    const type = input?.type === "rss" || input?.type === "github" || input?.type === "web" ? input.type : null; if (!type) throw new WatchError("invalid", "监视类型只能是 rss、github 或 web。");
    let target = clean(input?.target, 500); if (!target) throw new WatchError("invalid", "请填写 RSS 地址、GitHub 仓库（owner/repo）或公开网页地址。");
    if (type === "github") target = githubTarget(target); else { try { const u = await assertPublicUrl(target); target = u.href; } catch (e) { throw new WatchError("invalid", e instanceof Error ? e.message : "网址无效。"); } }
    const w: Watch = { id: newId("wt"), name: clean(input?.name, 80) || (type === "github" ? target : target.slice(0, 60)), type, target, enabled: true, baselineDone: false, lastChecked: null, lastHash: "", lastError: "", lastCount: 0, entriesSeen: [], createdAt: new Date().toISOString() };
    await this.mutate((d) => { if (d.watches.length >= 100) throw new WatchError("limit", "瞭望台最多监视 100 个来源。"); if (d.watches.some((x) => x.type === type && x.target === target)) throw new WatchError("invalid", "这个来源已经在监视列表里了。"); d.watches.unshift(w); });
    return w;
  }
  private feedUrl(w: Watch) { if (w.type === "rss") return w.target; if (w.type === "github") return `https://api.github.com/repos/${w.target}/releases?per_page=20`; return w.target; }
  private async inspect(w: Watch): Promise<{ entries?: FeedEntry[]; hash?: string }> {
    if (w.type === "web") { const r = await this.fetcher(w.target); if (r.contentType && !/(^text\/|application\/(xhtml\+xml|xml|json|rss\+xml|atom\+xml))/.test(r.contentType)) throw new WatchError("network", "返回的不是可读文本页面，无法监视文字变化。"); return { hash: pageHash(r.text) }; }
    const r = await this.fetcher(this.feedUrl(w)); if (w.type === "github") return { entries: parseGithubReleases(r.text) }; return { entries: parseRss(r.text, w.target) };
  }
  async refreshOne(id: string) {
    const cur = await this.read(); const w = cur.watches.find((x) => x.id === id); if (!w) throw new WatchError("not_found", "没有找到这个监视来源。");
    const now = new Date().toISOString(); let found: { entries?: FeedEntry[]; hash?: string };
    try { found = await this.inspect(w); } catch (e) { const message = e instanceof WatchError ? e.message : "刷新失败。"; await this.mutate((d) => { const x = d.watches.find((w) => w.id === id); if (x) { x.lastChecked = now; x.lastError = message; } }); return { ok: false as const, id, error: message, newItems: 0 }; }
    let newItems = 0;
    await this.mutate((d) => {
      const x = d.watches.find((w) => w.id === id); if (!x) return; x.lastChecked = now; x.lastError = "";
      if (x.type === "web") { const h = found.hash || ""; if (!x.baselineDone) { x.baselineDone = true; x.lastHash = h; } else if (x.lastHash && x.lastHash !== h) { newItems = 1; d.inbox.unshift({ id: newId("wtm"), watchId: x.id, watchName: x.name, type: x.type, title: `${x.name} 有更新`, url: x.target, summary: "公开网页的文字内容发生了变化。", at: now, read: false }); x.lastHash = h; } else x.lastHash = h; x.lastCount = newItems; return; }
      const entries = found.entries || []; const seen = new Set(x.entriesSeen); const fresh = entries.filter((e) => !seen.has(e.key));
      if (!x.baselineDone) { x.baselineDone = true; x.entriesSeen = entries.map((e) => e.key).slice(0, 200); x.lastCount = 0; return; }
      const delivered = fresh.slice(0, 20); for (const e of delivered) d.inbox.unshift({ id: newId("wtm"), watchId: x.id, watchName: x.name, type: x.type, title: e.title.slice(0, 200), url: e.url, summary: e.summary || e.at || "", at: now, read: false }); newItems = delivered.length; x.entriesSeen = [...delivered.map((e) => e.key), ...x.entriesSeen].filter((v, i, a) => a.indexOf(v) === i).slice(0, 200); x.lastCount = newItems;
    });
    return { ok: true as const, id, newItems };
  }
  async refresh(id?: string) { if (id) return { results: [await this.refreshOne(id)], unread: (await this.read()).inbox.filter((i) => !i.read).length }; const d = await this.read(); const enabled = d.watches.filter((x) => x.enabled); const results: Awaited<ReturnType<WatchStore["refreshOne"]>>[] = []; for (let i = 0; i < enabled.length; i += 4) { const batch = await Promise.all(enabled.slice(i, i + 4).map((w) => this.refreshOne(w.id))); results.push(...batch); } return { results, unread: (await this.read()).inbox.filter((i) => !i.read).length }; }
  async markRead(id?: string) { let changed = 0; await this.mutate((d) => { for (const i of d.inbox) { if (!i.read && (!id || i.id === id)) { i.read = true; changed++; } } }); if (id && !changed) { const exists = (await this.read()).inbox.some((i) => i.id === id); if (!exists) throw new WatchError("not_found", "没有找到这条收件箱消息。"); } return { changed }; }
  async remove(id: string, confirm: boolean) { if (confirm !== true) throw new WatchError("invalid", "删除监视来源前需要明确确认（confirm: true）。"); await this.mutate((d) => { const i = d.watches.findIndex((w) => w.id === id); if (i < 0) throw new WatchError("not_found", "没有找到这个监视来源。"); d.watches.splice(i, 1); }); return { removed: id }; }
  async removeInbox(id: string, confirm: boolean) { if (confirm !== true) throw new WatchError("invalid", "删除收件箱消息前需要明确确认（confirm: true）。"); await this.mutate((d) => { const i = d.inbox.findIndex((m) => m.id === id); if (i < 0) throw new WatchError("not_found", "没有找到这条收件箱消息。"); d.inbox.splice(i, 1); }); return { removed: id }; }
}