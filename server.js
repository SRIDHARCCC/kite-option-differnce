const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const ROWS_FILE = path.join(__dirname, "rows.json");
const KITE_BIN = process.env.KITE_BIN || "kite";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SSE_CLIENTS = 20;
const MAX_SYMBOLS_PER_REQUEST = 100;
const MAX_ROWS_PER_TAB = 200;
const MAX_STDERR_BUF_CHARS = 8192;

const ALLOWED_HOSTS = new Set([
  `localhost:${PORT}`,
  `127.0.0.1:${PORT}`,
  `[::1]:${PORT}`,
]);
const ALLOWED_ORIGINS = new Set([
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
  `http://[::1]:${PORT}`,
]);

const SYMBOL_RE = /^(NSE|BSE|NFO|MCX|CDS|BFO):[A-Z0-9 _&-]{1,40}$/i;
const ROW_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const EXPIRY_RE = /^\d{4}-\d{2}-\d{2}$/;
const STRIKE_RE = /^\d+(\.\d+)?$/;

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com 'unsafe-inline'; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

const TOP_INDICES = [
  { symbol: "NSE:NIFTY 50", token: 256265 },
  { symbol: "NSE:NIFTY BANK", token: 260105 },
];

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const STATUS_CACHE_TTL_MS = 30000;
const OPTIONS_CACHE_TTL_MS = 10 * 60 * 1000;
const KITE_CONFIG_PATH =
  process.env.KITE_CONFIG ||
  (process.env.APPDATA
    ? path.join(process.env.APPDATA, "kite", "config.json")
    : path.join(require("os").homedir(), ".config", "kite", "config.json"));

let statusCache = { ts: 0, data: null };
let optionsCache = { ts: 0, data: null };
let optionsInflight = null;
let crudeOptionsCache = { ts: 0, data: null };
let crudeOptionsInflight = null;
let crudeFutureToken = null;
let lastConfigSig = "";

// Checks only whether an access token is currently saved (never logs/exposes it)
function hasSavedAccessToken() {
  if (process.env.KITE_ACCESS_TOKEN) return true;
  try {
    const raw = fs.readFileSync(KITE_CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return Boolean(parsed && typeof parsed.access_token === "string" && parsed.access_token.trim());
  } catch (_) {
    return false;
  }
}

function getConfigSig() {
  try {
    const st = fs.statSync(KITE_CONFIG_PATH);
    return `${st.size}:${st.mtimeMs}`;
  } catch (_) {
    return "missing";
  }
}

// Bidirectional symbol <-> instrument_token maps
const symbolToToken = new Map(TOP_INDICES.map((i) => [i.symbol, i.token]));
const tokenToSymbol = new Map(TOP_INDICES.map((i) => [i.token, i.symbol]));

// Shared WebSocket stream state
const sseClients = new Map(); // clientId -> { res, symbols: Set<string> }
const latestQuotes = new Map(); // symbol -> normalized quote
let streamProc = null;
let activeTokenKey = "";
let restartTimer = null;
let reconnectTimer = null;
let streamStderrBuf = "";
let lastAuthExpired = false;

function runKite(args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    execFile(
      KITE_BIN,
      args,
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const message = (stderr || stdout || err.message || "").trim();
          return reject(new Error(message || "kite exited with error"));
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseErr) {
          reject(new Error(`Invalid JSON from kite: ${parseErr.message}`));
        }
      }
    );
  });
}

function isAuthError(message) {
  const text = String(message || "").toLowerCase();
  return (
    text.includes("tokenexception") ||
    text.includes("access_token") ||
    text.includes("incorrect `api_key`") ||
    text.includes("unauthorized") ||
    text.includes("401") ||
    text.includes("403") ||
    text.includes("session expired") ||
    text.includes("not logged in") ||
    text.includes("kite auth login") ||
    (text.includes("token") &&
      (text.includes("expired") || text.includes("invalid") || text.includes("missing")))
  );
}

function isValidSymbol(sym) {
  return typeof sym === "string" && !sym.startsWith("-") && SYMBOL_RE.test(sym);
}

function isAllowedHost(req) {
  const host = String(req.headers.host || "").toLowerCase();
  return ALLOWED_HOSTS.has(host);
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  return ALLOWED_ORIGINS.has(String(origin).toLowerCase());
}

function hasJsonContentType(req) {
  const ct = String(req.headers["content-type"] || "")
    .toLowerCase()
    .split(";")[0]
    .trim();
  return ct === "application/json";
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on("data", (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        aborted = true;
        const err = new Error("Request body too large");
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (aborted) return;
      if (totalBytes === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (_) {
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
  });
}

function normalizeRestQuote(symbol, raw) {
  if (!raw || typeof raw !== "object") return null;
  const ohlc = raw.ohlc || {};
  const lastPrice = Number(raw.last_price ?? 0);
  const closePrice = Number(ohlc.close ?? 0);
  const rawNetChange = Number(raw.net_change ?? 0);
  const change =
    rawNetChange !== 0 ? rawNetChange : closePrice > 0 ? lastPrice - closePrice : 0;
  const changePct = closePrice > 0 ? (change / closePrice) * 100 : 0;
  const depth = raw.depth || null;
  const bidRaw = depth && Array.isArray(depth.buy) && depth.buy[0] ? Number(depth.buy[0].price) : NaN;
  const askRaw = depth && Array.isArray(depth.sell) && depth.sell[0] ? Number(depth.sell[0].price) : NaN;

  return {
    symbol,
    tradingsymbol: raw.tradingsymbol || symbol.split(":")[1] || symbol,
    instrument_token: raw.instrument_token ?? null,
    last_price: lastPrice,
    bid: Number.isFinite(bidRaw) && bidRaw > 0 ? bidRaw : null,
    ask: Number.isFinite(askRaw) && askRaw > 0 ? askRaw : null,
    change: Number(change.toFixed(2)),
    change_pct: Number(changePct.toFixed(2)),
    timestamp: raw.timestamp || raw.last_trade_time || "",
  };
}

function normalizeWsTick(tick) {
  if (!tick || typeof tick !== "object") return null;
  const token = Number(tick.instrument_token);
  const symbol = tokenToSymbol.get(token);
  if (!symbol) return null;

  const prev = latestQuotes.get(symbol);
  const lastPrice = Number(tick.last_price ?? (prev ? prev.last_price : 0));
  const closePrice = Number(tick.close ?? (prev ? prev.close : 0));
  const change = closePrice > 0 ? lastPrice - closePrice : 0;
  const changePct = closePrice > 0 ? (change / closePrice) * 100 : 0;
  const hasDepth = tick.depth !== undefined;
  const depth = hasDepth ? tick.depth : null;
  const bidRaw = depth && Array.isArray(depth.buy) && depth.buy[0] ? Number(depth.buy[0].price) : NaN;
  const askRaw = depth && Array.isArray(depth.sell) && depth.sell[0] ? Number(depth.sell[0].price) : NaN;

  const normalized = {
    symbol,
    tradingsymbol: symbol.split(":")[1] || symbol,
    instrument_token: token,
    last_price: lastPrice,
    bid: hasDepth ? (Number.isFinite(bidRaw) && bidRaw > 0 ? bidRaw : null) : prev ? prev.bid ?? null : null,
    ask: hasDepth ? (Number.isFinite(askRaw) && askRaw > 0 ? askRaw : null) : prev ? prev.ask ?? null : null,
    close: closePrice,
    change: Number(change.toFixed(2)),
    change_pct: Number(changePct.toFixed(2)),
    timestamp: tick.exchange_time || tick.last_trade_time || new Date().toISOString(),
  };
  latestQuotes.set(symbol, normalized);
  return normalized;
}

function sendSse(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch (_) {}
}

function broadcastSse(event, data) {
  for (const client of sseClients.values()) {
    sendSse(client.res, event, data);
  }
}

function computeDesiredTokens() {
  const tokens = new Set(TOP_INDICES.map((i) => i.token));
  if (crudeFutureToken) tokens.add(crudeFutureToken);
  for (const client of sseClients.values()) {
    for (const sym of client.symbols) {
      const tok = symbolToToken.get(sym);
      if (tok) tokens.add(tok);
    }
  }
  return [...tokens].sort((a, b) => a - b);
}

function stopStreamProc() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (streamProc) {
    const proc = streamProc;
    streamProc = null;
    try {
      proc.kill();
    } catch (_) {}
  }
}

function scheduleStreamSync() {
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    syncStream();
  }, 200);
}

function syncStream() {
  if (sseClients.size === 0) {
    activeTokenKey = "";
    stopStreamProc();
    return;
  }

  // Immediately close WebSocket if user logged out
  if (!hasSavedAccessToken()) {
    activeTokenKey = "";
    stopStreamProc();
    lastAuthExpired = true;
    broadcastSse("status", {
      state: "auth_expired",
      auth_expired: true,
      error: "Not logged in. Run `kite auth login`.",
    });
    return;
  }

  const tokens = computeDesiredTokens();
  const nextKey = tokens.join(",");

  // Reuse existing WebSocket if subscribed tokens haven't changed
  if (streamProc && nextKey === activeTokenKey) {
    return;
  }

  stopStreamProc();
  activeTokenKey = nextKey;
  streamStderrBuf = "";
  lastAuthExpired = false;

  const args = [
    "stream",
    "ticks",
    "--tokens",
    tokens.join(","),
    "--mode",
    "full",
    "--limit",
    "0",
    "--timeout-seconds",
    "0",
    "--json",
  ];

  const proc = spawn(KITE_BIN, args, {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  streamProc = proc;

  let stdoutBuf = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        // Handle single NDJSON tick line
        if (parsed && parsed.instrument_token !== undefined) {
          const tick = normalizeWsTick(parsed);
          if (tick) {
            if (lastAuthExpired) {
              lastAuthExpired = false;
              broadcastSse("status", { state: "live", auth_expired: false });
            }
            broadcastSse("tick", tick);
          }
        }
      } catch (_) {
        // Ignore non-JSON diagnostic lines
      }
    }
  });

  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk) => {
    streamStderrBuf += chunk;
    if (streamStderrBuf.length > MAX_STDERR_BUF_CHARS) {
      streamStderrBuf = streamStderrBuf.slice(-MAX_STDERR_BUF_CHARS);
    }
  });

  proc.on("close", (code) => {
    // Only react if this is still the active process
    if (streamProc !== proc) return;
    streamProc = null;

    if (sseClients.size === 0) return;

    if (isAuthError(streamStderrBuf)) {
      console.error("Kite stream auth error:", streamStderrBuf.trim());
      lastAuthExpired = true;
      broadcastSse("status", {
        state: "auth_expired",
        auth_expired: true,
        error: "Session expired or not logged in. Run `kite auth login`.",
      });
      // Retry slowly while waiting for user to run `kite auth login`
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (sseClients.size > 0) {
          activeTokenKey = "";
          syncStream();
        }
      }, 5000);
      return;
    }

    if (code !== 0) {
      if (streamStderrBuf.trim()) {
        console.error("Kite stream exited with code", code, streamStderrBuf.trim());
      }
      broadcastSse("status", { state: "reconnecting", auth_expired: false });
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (sseClients.size > 0) {
        activeTokenKey = "";
        syncStream();
      }
    }, 2000);
  });

  proc.on("error", (err) => {
    if (streamProc !== proc) return;
    streamStderrBuf += err.message;
    if (streamStderrBuf.length > MAX_STDERR_BUF_CHARS) {
      streamStderrBuf = streamStderrBuf.slice(-MAX_STDERR_BUF_CHARS);
    }
  });

  broadcastSse("status", { state: "live", auth_expired: false, tokens: tokens.length });
}

async function handleStatus(res) {
  const now = Date.now();
  if (statusCache.data && now - statusCache.ts < STATUS_CACHE_TTL_MS) {
    return sendJson(res, 200, statusCache.data);
  }
  try {
    const doctor = await runKite(["doctor", "--json"], 10000);
    const hasToken = Boolean(
      doctor.auth && doctor.auth.access_token && doctor.auth.access_token.present
    );
    const apiOk = Boolean(doctor.api && doctor.api.ok);
    const data = {
      ok: Boolean(doctor.ok),
      version: doctor.version || "unknown",
      api_ok: apiOk,
      auth_expired: !hasToken || !apiOk,
      mode: "websocket",
    };
    statusCache = { ts: now, data };
    return sendJson(res, 200, data);
  } catch (err) {
    console.error("handleStatus error:", err.message);
    const authExpired = isAuthError(err.message);
    return sendJson(res, authExpired ? 401 : 502, {
      ok: false,
      api_ok: false,
      auth_expired: authExpired,
      error: authExpired ? "Authentication required" : "Failed to query kite status",
    });
  }
}

async function loadNiftyOptions() {
  const now = Date.now();
  if (optionsCache.data && now - optionsCache.ts < OPTIONS_CACHE_TTL_MS) {
    return optionsCache.data;
  }
  if (optionsInflight) return optionsInflight;

  optionsInflight = (async () => {
    try {
      const result = await runKite(
        ["market", "search", "NIFTY", "--exchange", "NFO", "--limit", "0", "--json"],
        20000
      );
      const matches = (result.matches || []).filter(
        (m) =>
          m.name === "NIFTY" &&
          m.segment === "NFO-OPT" &&
          (m.instrument_type === "CE" || m.instrument_type === "PE") &&
          m.expiry
      );

      const byExpiryMap = new Map();
      for (const m of matches) {
        const sym = `${m.exchange}:${m.tradingsymbol}`;
        const tok = Number(m.instrument_token);
        if (Number.isFinite(tok) && tok > 0) {
          symbolToToken.set(sym, tok);
          tokenToSymbol.set(tok, sym);
        }

        if (!byExpiryMap.has(m.expiry)) {
          byExpiryMap.set(m.expiry, { strikesSet: new Set(), map: {} });
        }
        const entry = byExpiryMap.get(m.expiry);
        const strikeKey = Number(m.strike);
        entry.strikesSet.add(strikeKey);
        entry.map[`${strikeKey}|${m.instrument_type}`] = sym;
      }

      const expiries = [...byExpiryMap.keys()].sort();
      const byExpiry = {};
      for (const exp of expiries) {
        const entry = byExpiryMap.get(exp);
        byExpiry[exp] = {
          strikes: [...entry.strikesSet].sort((a, b) => a - b),
          map: entry.map,
        };
      }

      const data = {
        expiries,
        byExpiry,
        total_contracts: matches.length,
      };
      optionsCache = { ts: Date.now(), data };
      // If clients are already connected, ensure newly resolved tokens are streamed
      if (sseClients.size > 0) scheduleStreamSync();
      return data;
    } finally {
      optionsInflight = null;
    }
  })();

  return optionsInflight;
}

async function handleNiftyOptions(res) {
  try {
    const data = await loadNiftyOptions();
    return sendJson(res, 200, data);
  } catch (err) {
    console.error("handleNiftyOptions error:", err.message);
    const authExpired = isAuthError(err.message);
    return sendJson(res, authExpired ? 401 : 502, {
      error: authExpired ? "Authentication required" : "Failed to load NIFTY options",
      auth_expired: authExpired,
      expiries: [],
      byExpiry: {},
    });
  }
}

async function loadCrudeOptions() {
  const now = Date.now();
  if (crudeOptionsCache.data && now - crudeOptionsCache.ts < OPTIONS_CACHE_TTL_MS) {
    return crudeOptionsCache.data;
  }
  if (crudeOptionsInflight) return crudeOptionsInflight;

  crudeOptionsInflight = (async () => {
    try {
      const result = await runKite(
        ["market", "search", "CRUDEOIL", "--exchange", "MCX", "--limit", "0", "--json"],
        20000
      );
      const allMatches = result.matches || [];

      // Find nearest active standard CRUDEOIL future (exclude CRUDEOILM mini)
      const futures = allMatches
        .filter(
          (m) =>
            m.name === "CRUDEOIL" &&
            m.segment === "MCX-FUT" &&
            m.instrument_type === "FUT" &&
            m.expiry
        )
        .sort((a, b) => a.expiry.localeCompare(b.expiry));

      let future = null;
      if (futures.length > 0) {
        const f = futures[0];
        const fSym = `${f.exchange}:${f.tradingsymbol}`;
        const fTok = Number(f.instrument_token);
        if (Number.isFinite(fTok) && fTok > 0) {
          crudeFutureToken = fTok;
          symbolToToken.set(fSym, fTok);
          tokenToSymbol.set(fTok, fSym);
          future = {
            symbol: fSym,
            tradingsymbol: f.tradingsymbol,
            expiry: f.expiry,
            instrument_token: fTok,
          };
        }
      }

      // Standard CRUDEOIL MCX options (CE / PE)
      const optMatches = allMatches.filter(
        (m) =>
          m.name === "CRUDEOIL" &&
          m.segment === "MCX-OPT" &&
          (m.instrument_type === "CE" || m.instrument_type === "PE") &&
          m.expiry
      );

      const byExpiryMap = new Map();
      for (const m of optMatches) {
        const sym = `${m.exchange}:${m.tradingsymbol}`;
        const tok = Number(m.instrument_token);
        if (Number.isFinite(tok) && tok > 0) {
          symbolToToken.set(sym, tok);
          tokenToSymbol.set(tok, sym);
        }

        if (!byExpiryMap.has(m.expiry)) {
          byExpiryMap.set(m.expiry, { strikesSet: new Set(), map: {} });
        }
        const entry = byExpiryMap.get(m.expiry);
        const strikeKey = Number(m.strike);
        entry.strikesSet.add(strikeKey);
        entry.map[`${strikeKey}|${m.instrument_type}`] = sym;
      }

      const expiries = [...byExpiryMap.keys()].sort();
      const byExpiry = {};
      for (const exp of expiries) {
        const entry = byExpiryMap.get(exp);
        byExpiry[exp] = {
          strikes: [...entry.strikesSet].sort((a, b) => a - b),
          map: entry.map,
        };
      }

      const data = {
        expiries,
        byExpiry,
        future,
        total_contracts: optMatches.length,
      };
      crudeOptionsCache = { ts: Date.now(), data };
      if (sseClients.size > 0) scheduleStreamSync();
      return data;
    } finally {
      crudeOptionsInflight = null;
    }
  })();

  return crudeOptionsInflight;
}

async function handleCrudeOptions(res) {
  try {
    const data = await loadCrudeOptions();
    return sendJson(res, 200, data);
  } catch (err) {
    console.error("handleCrudeOptions error:", err.message);
    const authExpired = isAuthError(err.message);
    return sendJson(res, authExpired ? 401 : 502, {
      error: authExpired ? "Authentication required" : "Failed to load CRUDEOIL options",
      auth_expired: authExpired,
      expiries: [],
      byExpiry: {},
      future: null,
    });
  }
}

async function handleQuotes(res, urlObj) {
  const rawSymbols = urlObj.searchParams.get("symbols") || "";
  const parsed = [
    ...new Set(
      rawSymbols
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    ),
  ];

  if (parsed.some((s) => !isValidSymbol(s))) {
    return sendJson(res, 400, {
      error: "Invalid symbol format",
      quotes: {},
      server_time: new Date().toISOString(),
    });
  }

  const symbols = parsed.slice(0, MAX_SYMBOLS_PER_REQUEST);

  if (symbols.length === 0) {
    return sendJson(res, 200, { quotes: {}, server_time: new Date().toISOString() });
  }

  try {
    const rawMap = await runKite(["market", "quote", ...symbols, "--json"], 10000);
    const quotes = {};
    for (const [sym, data] of Object.entries(rawMap || {})) {
      const normalized = normalizeRestQuote(sym, data);
      if (normalized) {
        quotes[sym] = normalized;
        latestQuotes.set(sym, normalized);
      }
    }
    return sendJson(res, 200, { quotes, server_time: new Date().toISOString() });
  } catch (err) {
    console.error("handleQuotes error:", err.message);
    const authExpired = isAuthError(err.message);
    return sendJson(res, authExpired ? 401 : 502, {
      error: authExpired ? "Authentication required" : "Failed to fetch quotes",
      auth_expired: authExpired,
      quotes: {},
      server_time: new Date().toISOString(),
    });
  }
}

function handleStream(req, res, urlObj) {
  if (sseClients.size >= MAX_SSE_CLIENTS) {
    return sendJson(res, 503, { error: "Too many active stream clients" });
  }

  const requestedId = (urlObj.searchParams.get("clientId") || "").trim();
  if (requestedId && (!ROW_ID_RE.test(requestedId) || sseClients.has(requestedId))) {
    return sendJson(res, 409, { error: "Invalid or duplicate clientId" });
  }
  const clientId =
    requestedId || `c-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;

  const rawSymbols = urlObj.searchParams.get("symbols") || "";
  const symbols = new Set(
    rawSymbols
      .split(",")
      .map((s) => s.trim())
      .filter((s) => isValidSymbol(s))
      .slice(0, MAX_SYMBOLS_PER_REQUEST)
  );

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write("\n");

  sseClients.set(clientId, { res, symbols });

  // Send immediate snapshot of any cached quotes
  const snapshot = {};
  for (const [sym, q] of latestQuotes.entries()) snapshot[sym] = q;
  sendSse(res, "snapshot", { clientId, quotes: snapshot });
  sendSse(res, "status", {
    state: lastAuthExpired ? "auth_expired" : "live",
    auth_expired: lastAuthExpired,
  });

  scheduleStreamSync();

  const heartbeat = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch (_) {}
  }, 15000);

  req.on("close", () => {
    clearInterval(heartbeat);
    sseClients.delete(clientId);
    scheduleStreamSync();
  });
}

async function handleSubscribe(req, res) {
  try {
    const body = await readJsonBody(req);
    const clientId = String(body.clientId || "").trim();
    const list = Array.isArray(body.symbols) ? body.symbols : [];
    const client = sseClients.get(clientId);
    if (!client) {
      return sendJson(res, 200, { ok: false, reason: "client_not_connected" });
    }
    const clean = list
      .map((s) => String(s).trim())
      .filter((s) => isValidSymbol(s))
      .slice(0, MAX_SYMBOLS_PER_REQUEST);
    client.symbols = new Set(clean);
    scheduleStreamSync();
    return sendJson(res, 200, { ok: true, count: computeDesiredTokens().length });
  } catch (err) {
    return sendJson(res, err.statusCode || 400, { ok: false, error: "Invalid subscription request" });
  }
}

async function handleLogout(res) {
  try {
    await new Promise((resolve, reject) => {
      execFile(KITE_BIN, ["auth", "logout"], { timeout: 10000, windowsHide: true }, (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || stdout || err.message || "").trim()));
        resolve();
      });
    });
    activeTokenKey = "";
    statusCache = { ts: 0, data: null };
    stopStreamProc();
    lastAuthExpired = true;
    broadcastSse("status", {
      state: "auth_expired",
      auth_expired: true,
      error: "Logged out. Run `kite auth login`.",
    });
    return sendJson(res, 200, { ok: true });
  } catch (err) {
    console.error("handleLogout error:", err.message);
    return sendJson(res, 500, { ok: false, error: "Failed to log out" });
  }
}

async function handleOpenLogin(res) {
  try {
    const child = spawn(
      "cmd.exe",
      [
        "/c",
        "start",
        "Kite Auth Login",
        "powershell",
        "-NoProfile",
        "-Command",
        "& $env:KITE_BIN auth login; if ($LASTEXITCODE -ne 0) { Read-Host 'Press Enter to close' }",
      ],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
        env: { ...process.env, KITE_BIN },
      }
    );
    child.unref();
    return sendJson(res, 200, { ok: true });
  } catch (err) {
    console.error("handleOpenLogin error:", err.message);
    return sendJson(res, 500, { ok: false, error: "Failed to open login terminal" });
  }
}

function sanitizeLeg(rawLeg) {
  if (!rawLeg || typeof rawLeg !== "object") return null;
  const expiry = typeof rawLeg.expiry === "string" ? rawLeg.expiry.trim() : "";
  if (expiry && !EXPIRY_RE.test(expiry)) return null;

  let strike = "";
  if (typeof rawLeg.strike === "number" && Number.isFinite(rawLeg.strike) && rawLeg.strike >= 0) {
    strike = String(rawLeg.strike);
  } else if (typeof rawLeg.strike === "string") {
    strike = rawLeg.strike.trim();
  }
  if (strike && !STRIKE_RE.test(strike)) return null;

  const type = rawLeg.type === "CE" || rawLeg.type === "PE" ? rawLeg.type : null;
  if (!type) return null;

  const leg = { expiry, strike, type };
  if (rawLeg.priceMode === "ltp" || rawLeg.priceMode === "bid" || rawLeg.priceMode === "ask") {
    leg.priceMode = rawLeg.priceMode;
  }
  return leg;
}

function sanitizeState(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.tabs)) return null;
  if (body.tabs.length < 3 || body.tabs.length > 4) return null;

  const tabs = [];
  for (const tabRows of body.tabs) {
    if (!Array.isArray(tabRows) || tabRows.length > MAX_ROWS_PER_TAB) return null;
    const cleanRows = [];
    for (const r of tabRows) {
      if (!r || typeof r !== "object" || typeof r.id !== "string" || !ROW_ID_RE.test(r.id)) {
        return null;
      }
      const a = sanitizeLeg(r.a);
      const b = sanitizeLeg(r.b);
      if (!a || !b) return null;
      cleanRows.push({ id: r.id, a, b });
    }
    tabs.push(cleanRows);
  }

  const activeTab =
    Number.isInteger(body.activeTab) && body.activeTab >= 0 && body.activeTab < tabs.length
      ? body.activeTab
      : 0;
  const priceMode = normalizePriceMode(body.priceMode);
  return { activeTab, priceMode, tabs };
}

async function handleGetState(res) {
  try {
    if (!fs.existsSync(ROWS_FILE)) {
      return sendJson(res, 200, { exists: false, state: null });
    }
    const raw = await fs.promises.readFile(ROWS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    const clean = sanitizeState(parsed);
    if (!clean) {
      return sendJson(res, 200, { exists: false, state: null });
    }
    return sendJson(res, 200, { exists: true, state: clean });
  } catch (err) {
    console.error("handleGetState error:", err.message);
    return sendJson(res, 200, { exists: false, state: null, error: "Failed to load saved state" });
  }
}

function normalizePriceMode(raw) {
  const valid = new Set(["ltp", "bid", "ask"]);
  const a = raw && typeof raw.a === "string" && valid.has(raw.a) ? raw.a : "ltp";
  const b = raw && typeof raw.b === "string" && valid.has(raw.b) ? raw.b : "ltp";
  return { a, b };
}

async function handleSaveState(req, res) {
  try {
    const body = await readJsonBody(req);
    const clean = sanitizeState(body);
    if (!clean) {
      return sendJson(res, 400, { ok: false, error: "Invalid state format" });
    }
    const payload = JSON.stringify(clean, null, 2);
    const tmpFile = `${ROWS_FILE}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      await fs.promises.writeFile(tmpFile, payload, "utf8");
      await fs.promises.rename(tmpFile, ROWS_FILE);
    } catch (writeErr) {
      await fs.promises.unlink(tmpFile).catch(() => {});
      throw writeErr;
    }
    return sendJson(res, 200, { ok: true });
  } catch (err) {
    console.error("handleSaveState error:", err.message);
    const status = err.statusCode || 500;
    return sendJson(res, status, {
      ok: false,
      error: status === 413 ? "Request body too large" : status === 400 ? "Invalid JSON body" : "Failed to save state",
    });
  }
}

function serveStatic(res, urlObj) {
  let reqPath;
  try {
    reqPath = decodeURIComponent(urlObj.pathname);
  } catch (_) {
    res.writeHead(400, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Bad Request");
  }
  if (reqPath.includes("\0")) {
    res.writeHead(400, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Bad Request");
  }
  if (reqPath === "/") reqPath = "/index.html";

  const resolved = path.resolve(PUBLIC_DIR, "." + path.posix.normalize("/" + reqPath));
  const rel = path.relative(PUBLIC_DIR, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    res.writeHead(403, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Forbidden");
  }

  fs.readFile(resolved, (err, data) => {
    if (err) {
      res.writeHead(err.code === "ENOENT" ? 404 : 500, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/plain; charset=utf-8",
      });
      return res.end(err.code === "ENOENT" ? "Not Found" : "Internal Server Error");
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": [".html", ".js", ".css"].includes(ext) ? "no-cache" : "public, max-age=300",
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!isAllowedHost(req)) {
      return sendJson(res, 403, { error: "Forbidden host" });
    }
    const urlObj = new URL(req.url, `http://127.0.0.1:${PORT}`);
    if (req.method === "POST") {
      if (!isAllowedOrigin(req)) {
        return sendJson(res, 403, { error: "Forbidden origin" });
      }
      if (!hasJsonContentType(req)) {
        return sendJson(res, 415, { error: "Content-Type must be application/json" });
      }
    }
    if (req.method === "GET" && urlObj.pathname === "/api/status") {
      return await handleStatus(res);
    }
    if (req.method === "GET" && urlObj.pathname === "/api/nifty-options") {
      return await handleNiftyOptions(res);
    }
    if (req.method === "GET" && urlObj.pathname === "/api/crude-options") {
      return await handleCrudeOptions(res);
    }
    if (req.method === "GET" && urlObj.pathname === "/api/quotes") {
      return await handleQuotes(res, urlObj);
    }
    if (req.method === "GET" && urlObj.pathname === "/api/stream") {
      return handleStream(req, res, urlObj);
    }
    if (req.method === "POST" && urlObj.pathname === "/api/subscribe") {
      return await handleSubscribe(req, res);
    }
    if (req.method === "POST" && urlObj.pathname === "/api/open-login") {
      return await handleOpenLogin(res);
    }
    if (req.method === "POST" && urlObj.pathname === "/api/logout") {
      return await handleLogout(res);
    }
    if (req.method === "GET" && urlObj.pathname === "/api/state") {
      return await handleGetState(res);
    }
    if (req.method === "POST" && urlObj.pathname === "/api/state") {
      return await handleSaveState(req, res);
    }
    return serveStatic(res, urlObj);
  } catch (err) {
    console.error("Unhandled request error:", err.message);
    return sendJson(res, 500, { error: "Internal server error" });
  }
});

function watchAuthConfig() {
  lastConfigSig = getConfigSig();
  setInterval(() => {
    const sig = getConfigSig();
    if (sig === lastConfigSig) return;
    lastConfigSig = sig;
    statusCache = { ts: 0, data: null };

    if (!hasSavedAccessToken()) {
      activeTokenKey = "";
      stopStreamProc();
      lastAuthExpired = true;
      broadcastSse("status", {
        state: "auth_expired",
        auth_expired: true,
        error: "Logged out. Run `kite auth login`.",
      });
    } else if (lastAuthExpired) {
      lastAuthExpired = false;
      activeTokenKey = "";
      if (sseClients.size > 0) {
        syncStream();
      } else {
        broadcastSse("status", { state: "live", auth_expired: false });
      }
    }
  }, 1000);
}

function shutdown() {
  stopStreamProc();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("exit", () => stopStreamProc());

watchAuthConfig();

server.listen(PORT, "127.0.0.1", () => {
  console.log(`NIFTY Options Diff Desk (WebSocket) running at http://localhost:${PORT}`);
  console.log(`Using kite CLI: ${KITE_BIN}`);
});
