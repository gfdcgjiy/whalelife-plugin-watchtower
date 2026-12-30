/*! 口袋 pocket · 公开网页地址校验。
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const MAX_URL_LENGTH = 2048;

/** Normalize a user-supplied public web address. Rejects non-web and credentialed URLs. */
export function normalizeUrl(input: string): string {
  if (typeof input !== "string") throw new Error("网址必须是文字。");
  let text = input.trim();
  if (!text) throw new Error("请提供网址。");
  if (text.length > MAX_URL_LENGTH) throw new Error(`网址太长，最多 ${MAX_URL_LENGTH} 字。`);
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)) {
    if (!/^[a-zA-Z0-9\u00a1-\uffff.-]+\.[a-zA-Z\u00a1-\uffff]{2,}(?::\d+)?(?:[/?#]|$)/.test(text)) {
      throw new Error("不是有效的网页网址。");
    }
    text = "https://" + text;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("不是有效的网页网址。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("只支持 http/https 网页链接。");
  if (url.username || url.password) throw new Error("网址不能包含账号或密码。");
  if (!url.hostname) throw new Error("网址缺少域名。");
  url.hash = "";
  return url.href;
}

function parseIpv4(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function expandIpv6(address: string): number[] | null {
  let text = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (text.includes("%")) text = text.slice(0, text.indexOf("%"));
  const lastColon = text.lastIndexOf(":");
  if (lastColon < 0) return null;
  const last = text.slice(lastColon + 1);
  if (last.includes(".")) {
    const v4 = parseIpv4(last);
    if (!v4) return null;
    const high = ((v4[0] << 8) | v4[1]).toString(16);
    const low = ((v4[2] << 8) | v4[3]).toString(16);
    text = text.slice(0, lastColon + 1) + high + ":" + low;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if ([...left, ...right].some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...right]
    .map((part) => Number.parseInt(part, 16));
  return groups.length === 8 && groups.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? groups : null;
}

function ipv4FromWords(high: number, low: number): string {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

function isPrivateIpv6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const leadingZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (leadingZero && g6 === 0 && g7 === 0) return true; // ::
  if (leadingZero && g6 === 0 && g7 === 1) return true; // ::1
  // IPv4-mapped ::ffff:0:0/96 and IPv4-compatible ::/96: inspect the embedded IPv4.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    if (g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
    return isPrivateAddress(ipv4FromWords(g6, g7));
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true; // NAT64
  if (g0 === 0x2002) return isPrivateAddress(ipv4FromWords(g1, g2)); // 6to4 embedded IPv4
  if (g0 === 0x2001 && g1 === 0x0000) return true; // Teredo
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // discard-only 100::/64
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation 2001:db8::/32
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0) return true; // benchmarking 2001:2::/48
  if ((g0 & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true; // link-local / site-local
  if ((g0 & 0xff00) === 0xff00) return true; // multicast ff00::/8
  return false;
}

/** True for loopback, LAN, link-local, multicast, documentation and other non-public addresses. */
export function isPrivateAddress(address: string): boolean {
  const clean = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const family = isIP(clean);
  if (family === 4) {
    const p = parseIpv4(clean)!;
    const [a, b, c] = p;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 198 && (b === 18 || b === 19 || b === 51)) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a >= 224) return true;
    return false;
  }
  if (family === 6) {
    const groups = expandIpv6(clean);
    return groups ? isPrivateIpv6(groups) : true;
  }
  return true;
}

export function isPrivateHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (isIP(host)) return isPrivateAddress(host);
  return false;
}

/** Validate a URL and ensure every resolved address is public (blocks obvious SSRF). */
export async function assertPublicUrl(input: string): Promise<URL> {
  const normalized = normalizeUrl(input);
  const url = new URL(normalized);
  if (isPrivateHostname(url.hostname)) throw new Error("只能监视公开网页，本机或局域网地址不支持。");
  if (!isIP(url.hostname.replace(/^\[|\]$/g, ""))) {
    let addresses: Array<{ address: string; family?: number }>;
    try {
      addresses = await lookup(url.hostname, { all: true, verbatim: true });
    } catch {
      throw new Error("无法解析该网址的域名。");
    }
    if (!addresses.length) throw new Error("无法解析该网址的域名。");
    if (addresses.some((entry) => isPrivateAddress(entry.address))) {
      throw new Error("只能监视公开网页，这个域名解析到了本机或局域网地址。");
    }
  }
  return url;
}