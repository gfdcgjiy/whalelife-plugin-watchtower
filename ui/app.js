(() => {
  const API = "/plugins/watchtower/api/"; const $ = (id) => document.getElementById(id);
  const el = (t, c, x) => { const n = document.createElement(t); if (c) n.className = c; if (x !== undefined) n.textContent = String(x); return n; };
  const msg = (n, s) => { n.textContent = s; n.hidden = !s; };
  const label = { rss: "RSS", github: "GitHub", web: "网页" };
  async function api(p, b) { const r = await fetch(API + p, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) }); const d = await r.json().catch(() => null); if (!r.ok || !d?.ok) throw new Error(d?.message || "操作失败"); return d; }
  function renderInbox(inbox) {
    const box = $("inbox"); box.replaceChildren(); if (!inbox.length) { box.append(el("p", "tower-empty", "收件箱是空的。先添加来源并刷新一次建立基线。")); return; }
    for (const m of inbox) {
      const row = el("article", "tower-item" + (m.read ? "" : " unread")); const top = el("div", "tower-top");
      if (typeof m.url === "string" && /^https?:\/\//i.test(m.url)) { const a = el("a", "tower-title tower-a", m.title); a.href = m.url; a.target = "_blank"; a.rel = "noopener noreferrer"; top.append(a); } else top.append(el("div", "tower-title", m.title));
      const acts = el("div", "tower-watch-actions");
      if (!m.read) { const rb = el("button", "wl-btn wl-btn-ghost", "标为已读"); rb.type = "button"; rb.addEventListener("click", async () => { try { await api("mark_read", { id: m.id }); await load(); } catch (e) { msg($("error"), e.message); } }); acts.append(rb); }
      const db = el("button", "wl-btn wl-btn-ghost", "删除"); db.type = "button"; db.addEventListener("click", async () => { if (!window.confirm("删除这条收件箱消息？")) return; try { await api("remove_inbox", { id: m.id, confirm: true }); await load(); } catch (e) { msg($("error"), e.message); } }); acts.append(db); top.append(acts); row.append(top);
      if (m.summary) row.append(el("div", "tower-desc", m.summary));
      row.append(el("div", "tower-meta", (label[m.type] || m.type) + " · " + m.watchName + " · " + new Date(m.at).toLocaleString("zh-CN")));
      box.append(row);
    }
  }
  function renderWatches(watches) {
    const box = $("watches"); box.replaceChildren(); if (!watches.length) { box.append(el("p", "tower-empty", "还没有监视来源。")); return; }
    for (const w of watches) {
      const row = el("article", "tower-item"); const top = el("div", "tower-top"); top.append(el("div", "tower-title", w.name));
      const acts = el("div", "tower-watch-actions"); const rb = el("button", "wl-btn wl-btn-ghost", "刷新"); rb.type = "button"; rb.addEventListener("click", async () => { try { msg($("error"), ""); const d = await api("refresh", { id: w.id }); await load(); msg($("notice"), "刷新完成：" + (d.results[0]?.ok ? "新增 " + d.results[0].newItems + " 条" : d.results[0]?.error || "失败")); } catch (e) { msg($("error"), e.message); } });
      const db = el("button", "wl-btn wl-btn-ghost", "删除"); db.type = "button"; db.addEventListener("click", async () => { if (!window.confirm("停止监视「" + w.name + "」？")) return; try { await api("remove", { id: w.id, confirm: true }); await load(); } catch (e) { msg($("error"), e.message); } });
      acts.append(rb, db); top.append(acts); row.append(top);
      row.append(el("div", "tower-desc", (label[w.type] || w.type) + " · " + w.target));
      let meta = "上次刷新：" + (w.lastChecked ? new Date(w.lastChecked).toLocaleString("zh-CN") : "尚未") + (w.baselineDone ? "" : "（首次刷新建立基线）") + (w.lastError ? " · 错误：" + w.lastError : "");
      row.append(el("div", "tower-meta", meta)); box.append(row);
    }
  }
  async function load() { try { msg($("error"), ""); const d = await api("list", { unreadOnly: $("unreadOnly").checked, limit: 100 }); $("badge").textContent = d.unread + " 条未读"; renderInbox(d.inbox); renderWatches(d.watches); } catch (e) { msg($("error"), e.message || "加载失败。"); } }
  $("addBtn").addEventListener("click", async () => { try { msg($("error"), ""); msg($("notice"), ""); await api("add", { type: $("type").value, target: $("target").value.trim(), name: $("name").value.trim() }); $("target").value = ""; $("name").value = ""; await load(); msg($("notice"), "已加入监视列表。可以点「刷新」建立基线。"); } catch (e) { msg($("error"), e.message); } });
  $("refreshBtn").addEventListener("click", async () => { try { msg($("error"), ""); msg($("notice"), "正在刷新…"); $("refreshBtn").disabled = true; const d = await api("refresh", {}); await load(); const bad = (d.results || []).filter((r) => !r.ok).length; const added = (d.results || []).reduce((s, r) => s + (r.newItems || 0), 0); msg($("notice"), "刷新完成：处理 " + (d.results || []).length + " 个来源，新增 " + added + " 条" + (bad ? "，" + bad + " 个失败（见来源列表）" : "。")); } catch (e) { msg($("error"), e.message || "刷新失败。"); } finally { $("refreshBtn").disabled = false; } });
  $("readAllBtn").addEventListener("click", async () => { try { await api("mark_read", {}); await load(); msg($("notice"), "全部标为已读。"); } catch (e) { msg($("error"), e.message); } });
  $("unreadOnly").addEventListener("change", load);
  load();
})();