const http = require("http");
const fs = require("fs");
const path = require("path");
const { execFile, spawn } = require("child_process");

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const ROWS_FILE = path.join(__dirname, "rows.json");
const KITE_BIN = process.env.KITE_BIN || "kite";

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

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        req.destroy();
        reject(new Error("Request body too large"));
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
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
  });

  proc.on("close", (code) => {
    // Only react if this is still the active process
    if (streamProc !== proc) return;
    streamProc = null;

    if (sseClients.size === 0) return;

    if (isAuthError(streamStderrBuf)) {
      lastAuthExpired = true;
      broadcastSse("status", {
        state: "auth_expired",
        auth_expired: true,
        error: streamStderrBuf.trim(),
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
    const authExpired = isAuthError(err.message);
    return sendJson(res, authExpired ? 401 : 502, {
      ok: false,
      api_ok: false,
      auth_expired: authExpired,
      error: err.message,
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
    const authExpired = isAuthError(err.message);
    return sendJson(res, authExpired ? 401 : 502, {
      error: err.message,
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
    const authExpired = isAuthError(err.message);
    return sendJson(res, authExpired ? 401 : 502, {
      error: err.message,
      auth_expired: authExpired,
      expiries: [],
      byExpiry: {},
      future: null,
    });
  }
}

async function handleQuotes(res, urlObj) {
  const rawSymbols = urlObj.searchParams.get("symbols") || "";
  const symbols = [
    ...new Set(
      rawSymbols
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    ),
  ].slice(0, 100);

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
    const authExpired = isAuthError(err.message);
    return sendJson(res, authExpired ? 401 : 502, {
      error: err.message,
      auth_expired: authExpired,
      quotes: {},
      server_time: new Date().toISOString(),
    });
  }
}

function handleStream(req, res, urlObj) {
  const clientId =
    (urlObj.searchParams.get("clientId") || "").trim() ||
    `c-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const rawSymbols = urlObj.searchParams.get("symbols") || "";
  const symbols = new Set(
    rawSymbols
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );

  res.writeHead(200, {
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
    client.symbols = new Set(list.map((s) => String(s).trim()).filter(Boolean));
    scheduleStreamSync();
    return sendJson(res, 200, { ok: true, count: computeDesiredTokens().length });
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: err.message });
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
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleOpenLogin(res) {
  try {
    const child = spawn(
      "cmd.exe",
      ["/c", "start", "Kite Auth Login", "powershell", "-NoProfile", "-Command", `${KITE_BIN} auth login; if ($LASTEXITCODE -ne 0) { Read-Host 'Press Enter to close' }`],
      { detached: true, stdio: "ignore", windowsHide: false }
    );
    child.unref();
    return sendJson(res, 200, { ok: true });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleGetState(res) {
  try {
    if (!fs.existsSync(ROWS_FILE)) {
      return sendJson(res, 200, { exists: false, state: null });
    }
    const raw = fs.readFileSync(ROWS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.tabs) || parsed.tabs.length < 3 || parsed.tabs.length > 4) {
      return sendJson(res, 200, { exists: false, state: null });
    }
    return sendJson(res, 200, { exists: true, state: parsed });
  } catch (err) {
    return sendJson(res, 200, { exists: false, state: null, error: err.message });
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
    if (!body || !Array.isArray(body.tabs) || body.tabs.length < 3 || body.tabs.length > 4) {
      return sendJson(res, 400, { ok: false, error: "Invalid state format" });
    }
    const activeTab =
      Number.isInteger(body.activeTab) && body.activeTab >= 0 && body.activeTab < body.tabs.length
        ? body.activeTab
        : 0;
    const priceMode = normalizePriceMode(body.priceMode);
    const payload = JSON.stringify({ activeTab, priceMode, tabs: body.tabs }, null, 2);
    const tmpFile = ROWS_FILE + ".tmp";
    fs.writeFileSync(tmpFile, payload, "utf8");
    fs.renameSync(tmpFile, ROWS_FILE);
    return sendJson(res, 200, { ok: true });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

function serveStatic(res, urlObj) {
  let reqPath = decodeURIComponent(urlObj.pathname);
  if (reqPath === "/") reqPath = "/index.html";

  const resolved = path.normalize(path.join(PUBLIC_DIR, reqPath));
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Forbidden");
  }

  fs.readFile(resolved, (err, data) => {
    if (err) {
      res.writeHead(err.code === "ENOENT" ? 404 : 500, {
        "Content-Type": "text/plain; charset=utf-8",
      });
      return res.end(err.code === "ENOENT" ? "Not Found" : "Internal Server Error");
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": [".html", ".js", ".css"].includes(ext) ? "no-cache" : "public, max-age=300",
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || `localhost:${PORT}`}`);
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
    return sendJson(res, 500, { error: err.message });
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
