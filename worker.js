// xjpxiatai-mail: catch-all inbox for *@xjpxiatai.ccwu.cc
// Email Routing -> this Worker -> KV (30 days) -> Bearer API for TempMail app.
// Bindings required: KV namespace MAIL_KV, secret API_TOKEN.

const RETENTION_SECONDS = 30 * 24 * 3600;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function decodeWords(s) {
  if (!s) return "";
  return s.replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (m, cs, enc, txt) => {
    try {
      if (enc.toLowerCase() === "b") {
        const bin = atob(txt);
        const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
        return new TextDecoder(cs).decode(bytes);
      }
      const qp = txt.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (x, h) =>
        String.fromCharCode(parseInt(h, 16)));
      const bytes = Uint8Array.from(qp, (c) => c.charCodeAt(0));
      return new TextDecoder(cs).decode(bytes);
    } catch { return txt; }
  });
}

function decodeBody(body, encoding, charset) {
  try {
    let bytes;
    const enc = (encoding || "").toLowerCase();
    if (enc.includes("base64")) {
      const bin = atob(body.replace(/\s/g, ""));
      bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    } else if (enc.includes("quoted-printable")) {
      const qp = body.replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (x, h) =>
        String.fromCharCode(parseInt(h, 16)));
      bytes = Uint8Array.from(qp, (c) => c.charCodeAt(0));
    } else {
      return body;
    }
    return new TextDecoder(charset || "utf-8").decode(bytes);
  } catch { return body; }
}

function parsePart(raw) {
  const split = raw.search(/\r?\n\r?\n/);
  const head = split >= 0 ? raw.slice(0, split) : "";
  const body = split >= 0 ? raw.slice(split).replace(/^\r?\n\r?\n/, "") : raw;
  const headers = {};
  let last = null;
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && last) { headers[last] += " " + line.trim(); continue; }
    const i = line.indexOf(":");
    if (i > 0) { last = line.slice(0, i).toLowerCase(); headers[last] = line.slice(i + 1).trim(); }
  }
  return { headers, body };
}

function extractText(raw) {
  const { headers, body } = parsePart(raw);
  const ctype = (headers["content-type"] || "text/plain").toLowerCase();
  if (ctype.includes("multipart/")) {
    const m = ctype.match(/boundary="?([^";]+)"?/);
    if (m) {
      let text = "", html = "";
      for (const part of body.split("--" + m[1])) {
        if (!part.trim() || part.trim() === "--") continue;
        const p = parsePart(part.replace(/^\r?\n/, ""));
        const pct = (p.headers["content-type"] || "text/plain").toLowerCase();
        const cs = (pct.match(/charset="?([^";]+)"?/) || [])[1];
        if (pct.includes("multipart/")) {
          const sub = extractText(part.replace(/^\r?\n/, ""));
          text = text || sub.text; html = html || sub.html;
        } else if (pct.includes("text/plain") && !text) {
          text = decodeBody(p.body, p.headers["content-transfer-encoding"], cs);
        } else if (pct.includes("text/html") && !html) {
          html = decodeBody(p.body, p.headers["content-transfer-encoding"], cs);
        }
      }
      return { text, html, headers };
    }
  }
  const cs = (ctype.match(/charset="?([^";]+)"?/) || [])[1];
  const decoded = decodeBody(body, headers["content-transfer-encoding"], cs);
  return ctype.includes("text/html")
    ? { text: "", html: decoded, headers }
    : { text: decoded, html: "", headers };
}

function stripHtml(html) {
  return html.replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n))
    .replace(/\s+/g, " ").trim();
}

function extractOtp(subject, text) {
  const hay = (subject || "") + "\n" + (text || "");
  const kw = /(验证码|校验码|动态码|code|otp|verification|verify|passcode|pin)/i;
  let best = null, bestScore = -1;
  for (const m of hay.matchAll(/(?<!\d)(\d{4,8})(?!\d)/g)) {
    const code = m[1];
    if (/^(19|20)\d{2}$/.test(code)) continue;
    const around = hay.slice(Math.max(0, m.index - 60), m.index + code.length + 60);
    let score = kw.test(around) ? 10 : 0;
    if (code.length === 6) score += 3;
    if (/订单|金额|¥|\$|电话|手机|order|amount|total/i.test(around)) score -= 5;
    if (score > bestScore) { bestScore = score; best = code; }
  }
  return bestScore >= 10 ? best : (bestScore >= 3 ? best : null);
}

function extractLinks(text, html) {
  const links = new Set();
  for (const src of [text || "", html || ""]) {
    for (const m of src.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)) links.add(m[0]);
  }
  return [...links].slice(0, 20);
}

async function handleEmail(message, env) {
  const recipient = (message.to || "").toLowerCase();
  if (!recipient.endsWith("@xjpxiatai.ccwu.cc")) {
    message.setReject("unknown recipient");
    return;
  }
  const raw = await new Response(message.raw).text();
  const { text, html, headers } = extractText(raw);
  const subject = decodeWords(headers["subject"] || message.headers.get("subject") || "");
  const plain = text || stripHtml(html);
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  const record = {
    id,
    recipient,
    from: message.from || decodeWords(headers["from"] || ""),
    subject,
    text: plain.slice(0, 200000),
    html: html.slice(0, 200000),
    otp: extractOtp(subject, plain),
    links: extractLinks(plain, html),
    receivedAt: new Date().toISOString(),
  };
  await env.MAIL_KV.put("msg:" + recipient + ":" + id, JSON.stringify(record), {
    expirationTtl: RETENTION_SECONDS,
  });
}

// SHA-256 of the API token (token itself is not in this public repo).
const API_TOKEN_HASH = "ddd2731b33481ab1bca4c76ffe4272dc7751ded5f7874ee461b549698f34dc92";

async function authorized(request, env) {
  const auth = request.headers.get("authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  const token = auth.slice(7);
  if (env.API_TOKEN && token === env.API_TOKEN) return true;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex === API_TOKEN_HASH;
}

async function handleFetch(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/api/health") return json({ ok: true, service: "xjpxiatai-mail" });
  if (!(await authorized(request, env))) return json({ error: "unauthorized" }, 401);

  if (url.pathname === "/api/messages" && request.method === "GET") {
    const address = (url.searchParams.get("address") || "").toLowerCase();
    const all = url.searchParams.get("all") === "1";
    if (!address && !all) return json({ error: "address required" }, 400);
    const limit = Math.min(parseInt(url.searchParams.get("limit") || "50", 10) || 50, 100);
    const prefix = address ? "msg:" + address + ":" : "msg:";
    const listed = await env.MAIL_KV.list({ prefix, limit: 1000 });
    const records = [];
    for (const key of listed.keys) {
      const value = await env.MAIL_KV.get(key.name);
      if (value) records.push(JSON.parse(value));
    }
    records.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
    const messages = records.slice(0, limit).map(({ text, html, ...rest }) => ({
      ...rest,
      snippet: (text || "").slice(0, 200),
    }));
    return json({ messages });
  }

  const detail = url.pathname.match(/^\/api\/message\/([\w-]+)$/);
  if (detail && (request.method === "GET" || request.method === "DELETE")) {
    const listed = await env.MAIL_KV.list({ prefix: "msg:", limit: 1000 });
    const key = listed.keys.find((k) => k.name.endsWith(":" + detail[1]));
    if (!key) return json({ error: "not found" }, 404);
    if (request.method === "DELETE") {
      await env.MAIL_KV.delete(key.name);
      return json({ ok: true });
    }
    const value = await env.MAIL_KV.get(key.name);
    return json({ message: JSON.parse(value) });
  }

  return json({ error: "not found" }, 404);
}

export default {
  async email(message, env) { await handleEmail(message, env); },
  async fetch(request, env) { return handleFetch(request, env); },
};
