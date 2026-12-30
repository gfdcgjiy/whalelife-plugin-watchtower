import test from "node:test";
import assert from "node:assert/strict";
import { WatchStore, parseGithubReleases, parseRss } from "../lib/model.ts";
function mem() { let data: any = {}; return { get data() { return data; }, storage: { load: async () => structuredClone(data), save: async (n: any) => { data = structuredClone(n); } } }; }
const RSS = `<?xml version="1.0"?><rss><channel><title>测试源</title><item><title>第一篇</title><link>https://example.com/a</link><guid>a</guid><description><![CDATA[<p>介绍 A</p>]]></description><pubDate>Mon, 29 Dec 2026 10:00:00 GMT</pubDate></item><item><title>第二篇</title><link>https://example.com/b</link><guid>b</guid><description>B</description></item></channel></rss>`;
test("RSS 与 GitHub Release 解析", () => {
  const r = parseRss(RSS, "https://example.com/feed"); assert.equal(r.length, 2); assert.equal(r[0].title, "第一篇"); assert.equal(r[0].url, "https://example.com/a"); assert.equal(r[0].summary, "介绍 A");
  const atom = `<feed><entry><title>Atom 条目</title><link href="/post/1"/><id>tag:1</id><updated>2026-12-29T10:00:00Z</updated><summary>摘要</summary></entry></feed>`; const a = parseRss(atom, "https://example.com/"); assert.equal(a[0].url, "https://example.com/post/1");
  const gh = parseGithubReleases(JSON.stringify([{ tag_name: "v1.2.0", name: "版本一", html_url: "https://github.com/a/b/releases/tag/v1.2.0", published_at: "2026-12-29T10:00:00Z", body: "## 更新\n- 修复" }])); assert.equal(gh[0].key, "v1.2.0"); assert.equal(gh[0].title, "版本一（v1.2.0）"); assert.equal(gh[0].summary, "更新 修复");
  assert.throws(() => parseGithubReleases("not json"), /有效 JSON/);
});
test("监视添加校验、首次基线、后续新条目进收件箱", async () => {
  const m = mem(); let feed = RSS; const s = new WatchStore(m.storage, async () => ({ text: feed, contentType: "application/rss+xml" }));
  await assert.rejects(() => s.add({ type: "rss", target: "http://127.0.0.1/feed" }), /公开/);
  await assert.rejects(() => s.add({ type: "github", target: "not a repo" }), /owner\/repo/);
  // GitHub 添加时不做联网校验，方便测试核心刷新逻辑
  const w = await s.add({ type: "github", target: "https://github.com/Owner/Repo/", name: "仓库" }); assert.equal(w.target, "Owner/Repo");
  let gh = JSON.stringify([{ tag_name: "v1", name: "初版", html_url: "https://github.com/Owner/Repo/releases/tag/v1", published_at: "2026-12-29T10:00:00Z", body: "第一版" }]);
  const s2 = new WatchStore(m.storage, async () => ({ text: gh, contentType: "application/json" }));
  const first = await s2.refreshOne(w.id); assert.equal(first.ok, true); assert.equal(first.newItems, 0); assert.equal((await s2.list()).inbox.length, 0);
  gh = JSON.stringify([{ tag_name: "v2", name: "新版", html_url: "https://github.com/Owner/Repo/releases/tag/v2", published_at: "2026-12-30T10:00:00Z", body: "修复" }, { tag_name: "v1", name: "初版", html_url: "https://github.com/Owner/Repo/releases/tag/v1", published_at: "2026-12-29T10:00:00Z", body: "第一版" }]);
  const second = await s2.refreshOne(w.id); assert.equal(second.newItems, 1); const list = await s2.list(); assert.equal(list.unread, 1); assert.equal(list.inbox[0].title, "新版（v2）"); assert.equal(list.inbox[0].url, "https://github.com/Owner/Repo/releases/tag/v2");
  assert.equal((await s2.markRead(list.inbox[0].id)).changed, 1); assert.equal((await s2.list({ unreadOnly: true })).inbox.length, 0);
  await assert.rejects(() => s2.remove(w.id, false), /确认/); await s2.remove(w.id, true); assert.equal((await s2.list()).watches.length, 0);
});
test("网页监视：文字变化才提醒；错误记录且不影响已有数据", async () => {
  const m = mem(); let html = "<html><body><main>今天的通知：没有变化</main></body></html>"; let fail = false;
  const s = new WatchStore(m.storage, async () => { if (fail) throw new Error("boom"); return { text: html, contentType: "text/html" }; });
  // 直接构造 web 监视数据以避免 add 联网 DNS
  const raw = { watches: [{ id: "wt_aaaaaaaa", name: "通知页", type: "web", target: "https://example.com/notice", enabled: true, baselineDone: false, lastChecked: null, lastHash: "", lastError: "", lastCount: 0, entriesSeen: [], createdAt: "2026-12-30T00:00:00Z" }], inbox: [] };
  const s2 = new WatchStore({ load: async () => raw, save: async (n) => { Object.assign(raw, n); } }, async () => { if (fail) throw new Error("boom"); return { text: html, contentType: "text/html" }; });
  assert.equal((await s2.refreshOne("wt_aaaaaaaa")).newItems, 0); assert.equal((await s2.list()).inbox.length, 0);
  html = html.replace("没有变化", "改成明天下午三点"); assert.equal((await s2.refreshOne("wt_aaaaaaaa")).newItems, 1); const inbox = (await s2.list()).inbox; assert.equal(inbox.length, 1); assert.equal(inbox[0].title, "通知页 有更新");
  html = "<html><style>.x{color:red}</style><body>" + html.split("<body>")[1]; assert.equal((await s2.refreshOne("wt_aaaaaaaa")).newItems, 0);
  fail = true; const r = await s2.refreshOne("wt_aaaaaaaa"); assert.equal(r.ok, false); assert.equal((await s2.list()).inbox.length, 1);
  await assert.rejects(() => s2.markRead("wtm_missing"), /没有找到/);
  await assert.rejects(() => s2.removeInbox(inbox[0].id, false), /确认/); await s2.removeInbox(inbox[0].id, true); assert.equal((await s2.list()).totalInbox, 0);
});