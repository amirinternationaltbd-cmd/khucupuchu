"use strict";
/**
 * Khucupuchu - anonymous 1-to-1 random text chat.
 * - No accounts, no database, no chat history.
 * - A chat lives only in memory and disappears when either side leaves.
 * - Only a REPORTED chat (last messages) is written to reports.jsonl for review.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const REPORTS_FILE = path.join(__dirname, "reports.jsonl");
const SALT = process.env.IP_SALT || crypto.randomBytes(16).toString("hex");

const MAX_LEN = 500;            // max characters per message
const RATE_MAX = 6;             // messages ...
const RATE_WINDOW_MS = 4000;    // ... per window
const BAN_AFTER_REPORTS = 3;    // reports against one visitor before temp ban
const BAN_MS = 24 * 60 * 60 * 1000;
const TRANSCRIPT_KEEP = 40;     // messages kept in RAM so a report has context

// ---------- tiny static file server ----------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  if (urlPath === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    return res.end("ok");
  }
  if (urlPath === "/") urlPath = "/index.html";
  const filePath = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Not found");
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(data);
  });
});

// ---------- state ----------
const wss = new WebSocketServer({ server, maxPayload: 4 * 1024 });
let nextId = 1;
const clients = new Map();   // id -> client
let waiting = [];            // clients waiting for a partner
const reportCounts = new Map(); // ipHash -> {count, bannedUntil}

function ipHashOf(req) {
  const ip =
    (req.headers["cf-connecting-ip"] ||
      (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
      req.socket.remoteAddress ||
      "");
  return crypto.createHash("sha256").update(SALT + ip).digest("hex").slice(0, 24);
}

function send(c, obj) {
  if (c && c.ws.readyState === 1) c.ws.send(JSON.stringify(obj));
}

function broadcastOnline() {
  const n = clients.size;
  for (const c of clients.values()) send(c, { t: "online", n });
}
setInterval(broadcastOnline, 5000);

// A visitor's country: Cloudflare header if available, else the browser's time zone hint.
function guessCountry(req, tz) {
  const cf = req.headers["cf-ipcountry"];
  if (cf && cf !== "XX" && cf !== "T1") return cf.toUpperCase();
  if (tz === "Asia/Dhaka") return "BD";
  return "??";
}

function compatible(a, b) {
  // "bd" means: I only want people from Bangladesh.
  const aWantsOk = a.region !== "bd" || b.country === "BD";
  const bWantsOk = b.region !== "bd" || a.country === "BD";
  return aWantsOk && bWantsOk;
}

function removeFromQueue(c) {
  waiting = waiting.filter((w) => w !== c);
}

function pair(a, b) {
  a.partner = b;
  b.partner = a;
  a.state = b.state = "chatting";
  const chat = { transcript: [], startedAt: Date.now(), firstId: a.id };
  a.chat = b.chat = chat;
  send(a, { t: "matched" });
  send(b, { t: "matched" });
}

function endChat(c, notifyPartner = true) {
  const p = c.partner;
  c.partner = null;
  c.state = "idle";
  c.chat = null;
  if (p) {
    p.partner = null;
    p.state = "idle";
    p.chat = null;
    if (notifyPartner) send(p, { t: "ended" });
  }
}

function findPartner(c, region) {
  if (c.state === "chatting") endChat(c);
  removeFromQueue(c);
  c.region = region === "bd" ? "bd" : "all";
  const idx = waiting.findIndex((w) => w !== c && compatible(c, w));
  if (idx >= 0) {
    const other = waiting.splice(idx, 1)[0];
    pair(c, other);
  } else {
    c.state = "waiting";
    waiting.push(c);
    send(c, { t: "waiting" });
  }
}

// ---------- message safety ----------
const URL_RE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|me|bd|xyz|io|link|ly)\b)/i;
const PHONE_RE = /(\+?\d[\s\-]?){9,}/;

function checkText(raw) {
  if (typeof raw !== "string") return { ok: false };
  const text = raw.replace(/\s+/g, " ").trim().slice(0, MAX_LEN);
  if (!text) return { ok: false };
  if (URL_RE.test(text)) return { ok: false, reason: "links" };
  if (PHONE_RE.test(text)) return { ok: false, reason: "private" };
  return { ok: true, text };
}

function saveReport(reporter, reason) {
  const partner = reporter.partner;
  if (!partner || !reporter.chat) return;
  const entry = {
    at: new Date().toISOString(),
    reason: String(reason || "").slice(0, 80),
    reporter: reporter.ipHash,
    reported: partner.ipHash,
    transcript: reporter.chat.transcript.slice(-TRANSCRIPT_KEEP),
  };
  fs.appendFile(REPORTS_FILE, JSON.stringify(entry) + "\n", () => {});
  const rec = reportCounts.get(partner.ipHash) || { count: 0, bannedUntil: 0 };
  rec.count += 1;
  if (rec.count >= BAN_AFTER_REPORTS) {
    rec.bannedUntil = Date.now() + BAN_MS;
    rec.count = 0;
  }
  reportCounts.set(partner.ipHash, rec);
  if (rec.bannedUntil > Date.now()) {
    send(partner, { t: "banned" });
    partner.ws.close();
  }
}

// ---------- connections ----------
wss.on("connection", (ws, req) => {
  const ipHash = ipHashOf(req);
  const ban = reportCounts.get(ipHash);
  if (ban && ban.bannedUntil > Date.now()) {
    ws.send(JSON.stringify({ t: "banned" }));
    return ws.close();
  }

  const c = {
    id: nextId++,
    ws,
    ipHash,
    state: "idle",
    partner: null,
    chat: null,
    region: "all",
    country: guessCountry(req, ""),
    stamps: [],
    alive: true,
    typingAt: 0,
  };
  clients.set(c.id, c);
  send(c, { t: "online", n: clients.size });
  broadcastOnline();

  ws.on("pong", () => (c.alive = true));

  ws.on("message", (data) => {
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!m || typeof m.t !== "string") return;

    switch (m.t) {
      case "find": {
        if (typeof m.tz === "string") c.country = guessCountry(req, m.tz);
        findPartner(c, m.region);
        break;
      }
      case "msg": {
        if (c.state !== "chatting" || !c.partner) return;
        const now = Date.now();
        c.stamps = c.stamps.filter((s) => now - s < RATE_WINDOW_MS);
        if (c.stamps.length >= RATE_MAX) return send(c, { t: "warn", why: "slow" });
        c.stamps.push(now);
        const r = checkText(m.text);
        if (!r.ok) return r.reason && send(c, { t: "warn", why: r.reason });
        c.chat.transcript.push({ from: c.id === c.chat.firstId ? "A" : "B", text: r.text, at: now });
        send(c.partner, { t: "msg", text: r.text });
        send(c, { t: "sent", id: m.id });
        break;
      }
      case "typing": {
        if (c.state === "chatting" && c.partner) send(c.partner, { t: "typing", on: !!m.on });
        break;
      }
      case "report": {
        if (c.state === "chatting") {
          saveReport(c, m.reason);
          send(c, { t: "reported" });
          endChat(c);
        }
        break;
      }
      case "leave": {
        removeFromQueue(c);
        endChat(c);
        c.state = "idle";
        break;
      }
    }
  });

  ws.on("close", () => {
    removeFromQueue(c);
    endChat(c);
    clients.delete(c.id);
    broadcastOnline();
  });
  ws.on("error", () => {});
});

// drop dead connections
setInterval(() => {
  for (const c of clients.values()) {
    if (!c.alive) {
      c.ws.terminate();
      continue;
    }
    c.alive = false;
    try {
      c.ws.ping();
    } catch {}
  }
}, 30000);

if (require.main === module) {
  server.listen(PORT, () => console.log(`Khucupuchu running on http://localhost:${PORT}`));
}
module.exports = { server };
