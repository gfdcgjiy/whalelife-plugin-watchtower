/*! 瞭望台 watchtower · 连接时校验 DNS 的公开网页抓取辅助。
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import http from "node:http";
import https from "node:https";
import { lookup as dnsLookup } from "node:dns";
import { gunzipSync, inflateSync, inflateRawSync, brotliDecompressSync } from "node:zlib";
import { isPrivateAddress } from "./url.ts";

/**
 * DNS lookup used at socket-connect time. Every address returned is checked
 * again here, so a hostname that rebinds after assertPublicUrl cannot reach a
 * loopback / LAN / metadata address.
 */
export function publicLookup(hostname: string, options: any, callback: any): void {
  const opts = typeof options === "number" ? { family: options } : (options || {});
  dnsLookup(hostname, { ...opts, all: true }, (err: any, addresses: any) => {
    if (err) { callback(err); return; }
    const list: any[] = Array.isArray(addresses) ? addresses : [addresses];
    if (!list.length) {
      const e: any = new Error("无法解析该网址的域名。"); e.code = "ENOTFOUND"; callback(e); return;
    }
    if (list.some((entry) => isPrivateAddress(String(entry.address)))) {
      const e: any = new Error("只能访问公开网页，这个域名解析到了本机或局域网地址。"); e.code = "ESSRF"; callback(e); return;
    }
    const family = Number(opts.family) || 0;
    const filtered = family ? list.filter((entry) => entry.family === family) : list;
    if (!filtered.length) {
      const e: any = new Error("无法解析该网址的域名。"); e.code = "ENOTFOUND"; callback(e); return;
    }
    if (opts.all) { callback(null, filtered); return; }
    callback(null, filtered[0].address, filtered[0].family);
  });
}

export interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** One GET hop with connect-time IP validation, timeout, size limit and safe decompression. */
export async function httpGetOnce(rawUrl: string, opts: { headers?: Record<string, string>; timeoutMs: number; maxBytes: number; signal?: AbortSignal }): Promise<HttpResult> {
  const url = new URL(rawUrl);
  const mod: any = url.protocol === "https:" ? https : http;
  return await new Promise((resolve, reject) => {
    let done = false;
    let timer: any = null;
    let abortListener: (() => void) | null = null;
    let req: any = null;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (opts.signal && abortListener) opts.signal.removeEventListener("abort", abortListener);
      fn();
    };
    timer = setTimeout(() => {
      const e: any = new Error("请求超时。"); e.code = "ETIMEDOUT";
      try { req?.destroy(e); } catch { /* ignore */ }
      finish(() => reject(e));
    }, opts.timeoutMs);
    try {
      req = mod.request(url, { method: "GET", headers: opts.headers || {}, lookup: publicLookup as any, agent: false }, (res: any) => {
        const status = res.statusCode || 0;
        const headers = res.headers || {};
        if (status < 200 || status >= 300) { res.resume(); finish(() => resolve({ status, headers, body: Buffer.alloc(0) })); return; }
        const declared = Number(headers["content-length"] || 0);
        if (Number.isFinite(declared) && declared > opts.maxBytes) {
          const e: any = new Error("内容太大"); e.code = "ELIMIT"; res.resume(); try { req.destroy(); } catch { /* ignore */ }
          finish(() => reject(e)); return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: any) => {
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += b.length;
          if (total > opts.maxBytes) {
            const e: any = new Error("内容太大"); e.code = "ELIMIT"; try { res.destroy(); req.destroy(); } catch { /* ignore */ }
            finish(() => reject(e)); return;
          }
          chunks.push(b);
        });
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          const enc = String(headers["content-encoding"] || "").trim().toLowerCase();
          let body = raw;
          try {
            if (enc === "gzip" || enc === "x-gzip") body = gunzipSync(raw, { maxOutputLength: opts.maxBytes });
            else if (enc === "deflate") { try { body = inflateSync(raw, { maxOutputLength: opts.maxBytes }); } catch { body = inflateRawSync(raw, { maxOutputLength: opts.maxBytes }); } }
            else if (enc === "br") body = brotliDecompressSync(raw, { maxOutputLength: opts.maxBytes });
            else if (enc && enc !== "identity") throw Object.assign(new Error("不支持的压缩格式"), { code: "EENCODING" });
          } catch (e: any) {
            const code = e?.code === "ERR_BUFFER_TOO_LARGE" ? "ELIMIT" : "EENCODING";
            const err: any = new Error(code === "ELIMIT" ? "内容太大" : "网页压缩内容无法解码"); err.code = code;
            finish(() => reject(err)); return;
          }
          if (body.length > opts.maxBytes) {
            const e: any = new Error("内容太大"); e.code = "ELIMIT"; finish(() => reject(e)); return;
          }
          finish(() => resolve({ status, headers, body }));
        });
        res.on("error", (err: any) => finish(() => reject(err)));
      });
      req.on("error", (err: any) => finish(() => reject(err)));
      if (opts.signal) {
        abortListener = () => {
          const e: any = new Error("请求已取消。"); e.code = "ABORT_ERR";
          try { req?.destroy(e); } catch { /* ignore */ }
          finish(() => reject(e));
        };
        if (opts.signal.aborted) abortListener();
        else opts.signal.addEventListener("abort", abortListener, { once: true });
      }
      req.end();
    } catch (e) { finish(() => reject(e)); }
  });
}