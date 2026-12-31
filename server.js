const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");

const RAW_PORT = process.env.PORT !== undefined ? Number(process.env.PORT) : 3000;
if (!Number.isInteger(RAW_PORT) || RAW_PORT < 1 || RAW_PORT > 65535) {
  console.error("Invalid PORT environment variable. Must be an integer between 1 and 65535.");
  process.exit(1);
}
const PORT = RAW_PORT;
const PUBLIC_DIR = path.join(__dirname, "public");
const PUBLIC_REAL_DIR = fs.realpathSync(PUBLIC_DIR);
const ROWS_FILE = path.join(__dirname, "rows.json");
const RAW_KITE_BIN = (process.env.KITE_BIN || "kite").trim();

const API_CSRF_TOKEN = crypto.randomBytes(24).toString("hex");
const SESSION_COOKIE_NAME = "kite_session";
const SESSION_TOKEN = crypto.randomBytes(24).toString("hex");

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SSE_CLIENTS = 20;
const MAX_SSE_BUFFER_BYTES = 1024 * 1024;
const MAX_STDOUT_BUF_BYTES = 1024 * 1024;
const MAX_SYMBOLS_PER_REQUEST = 100;
const MAX_ROWS_PER_TAB = 200;
const MAX_STDERR_BUF_CHARS = 8192;
const MAX_CONCURRENT_KITE_PROCS = 4;
const OPEN_LOGIN_COOLDOWN_MS = 10000;
const STATUS_ERROR_COOLDOWN_MS = 10000;
const OPTIONS_ERROR_COOLDOWN_MS = 10000;
const SUBSCRIBE_WINDOW_MS = 2000;
const SUBSCRIBE_MAX_IN_WINDOW = 10;

const ALLOWED_HOSTS = new Set([
  `localhost:${PORT}`,
  `127.0.0.1:${PORT}`,
  `[::1]:${PORT}`,
  ...(PORT === 80 ? ["localhost", "127.0.0.1", "[::1]"] : []),
]);
const ALLOWED_ORIGINS = new Set([
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
  `http://[::1]:${PORT}`,
  ...(PORT === 80 ? ["http://localhost", "http://127.0.0.1", "http://[::1]"] : []),
]);

const SYMBOL_RE = /^(NSE|BSE|NFO|MCX|CDS|BFO):[A-Z0-9 _-]{1,40}$/i;
const ROW_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const EXPIRY_RE = /^\d{4}-\d{2}-\d{2}$/;
const STRIKE_RE = /^\d{1,10}(\.\d{1,4})?$/;

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

const SYSTEM_ROOT = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
const CMD_EXE =
  process.platform === "win32" ? path.join(SYSTEM_ROOT, "System32", "cmd.exe") : "cmd.exe";
const POWERSHELL_EXE =
  process.platform === "win32"
    ? path.join(SYSTEM_ROOT, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell";

const ALLOWED_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "HOME",
  "TEMP",
  "TMP",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
]);

let cachedKiteBin = null;
let activeKiteProcs = 0;
let lastOpenLoginTs = 0;

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (_) {
    return false;
  }
}

function isDisallowedWrapper(filePath) {
  if (process.platform !== "win32") return false;
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".cmd" || ext === ".bat";
}

function resolveKiteBin() {
  if (cachedKiteBin && isRegularFile(cachedKiteBin)) {
    return cachedKiteBin;
  }
  cachedKiteBin = null;
  if (!RAW_KITE_BIN) return null;

  const hasSeparator = RAW_KITE_BIN.includes("/") || RAW_KITE_BIN.includes("\\");
  if (hasSeparator || path.isAbsolute(RAW_KITE_BIN)) {
    const resolved = path.resolve(RAW_KITE_BIN);
    if (isDisallowedWrapper(resolved)) {
      throw new Error("KITE_BIN must not point to a .cmd or .bat wrapper");
    }
    if (isRegularFile(resolved)) {
      cachedKiteBin = resolved;
      return resolved;
    }
    return null;
  }

  if (isDisallowedWrapper(RAW_KITE_BIN)) {
    throw new Error("KITE_BIN must not point to a .cmd or .bat wrapper");
  }

  // Search PATH explicitly while skipping empty entries, '.', cwd, and app directory
  const blockedDirs = new Set([
    path.resolve(".").toLowerCase(),
    path.resolve(__dirname).toLowerCase(),
  ]);
  const pathEnv = process.env.PATH || "";
  const candidates =
    process.platform === "win32" && !path.extname(RAW_KITE_BIN)
      ? [`${RAW_KITE_BIN}.exe`, RAW_KITE_BIN]
      : [RAW_KITE_BIN];

  for (const rawDir of pathEnv.split(path.delimiter)) {
    const trimmed = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!trimmed || trimmed === ".") continue;
    const absDir = path.resolve(trimmed);
    if (blockedDirs.has(absDir.toLowerCase())) continue;
    for (const candidate of candidates) {
      const fullPath = path.join(absDir, candidate);
      if (isDisallowedWrapper(fullPath)) continue;
      if (isRegularFile(fullPath)) {
        cachedKiteBin = fullPath;
        return fullPath;
      }
    }
  }
  return null;
}

function buildKiteEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (ALLOWED_ENV_KEYS.has(upper) || upper.startsWith("KITE_")) {
      env[key] = value;
    }
  }
  return { ...env, ...extra };
}

function redactLog(text, maxLen = 500) {
  let out = String(text ?? "");
  out = out.replace(
    /((?:access_token|api_secret|api_key|enctoken|request_token|password|totp|authorization|bearer)["'\s:=]+)([^\s"',;}]+)/gi,
    "$1[REDACTED]"
  );
  out = out.replace(/\b[A-Za-z0-9+/=_-]{32,}\b/g, "[REDACTED]");
  out = out.replace(/[\r\n]+/g, " ").trim();
  if (out.length > maxLen) {
    out = out.slice(0, maxLen) + "...";
  }
  return out;
}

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
let statusInflight = null;
let statusErrorTs = 0;
let optionsCache = { ts: 0, data: null };
let optionsInflight = null;
let optionsErrorTs = 0;
let crudeOptionsCache = { ts: 0, data: null };
let crudeOptionsInflight = null;
let crudeOptionsErrorTs = 0;
let crudeFutureToken = null;
let lastConfigSig = "";

// Checks only whether an access token is currently saved (never logs/exposes it)
function hasSavedAccessToken() {
  if (typeof process.env.KITE_ACCESS_TOKEN === "string" && process.env.KITE_ACCESS_TOKEN.trim()) {
    return true;
  }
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
    let kiteBin;
    try {
      kiteBin = resolveKiteBin();
    } catch (err) {
      return reject(err);
    }
    if (!kiteBin) {
      return reject(new Error("kite CLI executable not found"));
    }
    if (activeKiteProcs >= MAX_CONCURRENT_KITE_PROCS) {
      const err = new Error("Too many concurrent kite CLI requests");
      err.statusCode = 503;
      return reject(err);
    }
    activeKiteProcs += 1;
    execFile(
      kiteBin,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: buildKiteEnv(),
      },
      (err, stdout, stderr) => {
        activeKiteProcs -= 1;
        if (err) {
          const message = redactLog(stderr || err.message || "kite exited with error");
          const outErr = new Error(message || "kite exited with error");
          if (stdout && isAuthError(stdout)) {
            outErr.authExpired = true;
          }
          return reject(outErr);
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

function isValidIsoDate(value) {
  if (typeof value !== "string" || !EXPIRY_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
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

function isAllowedFetchSite(req) {
  const site = req.headers["sec-fetch-site"];
  if (!site) return true;
  return String(site).toLowerCase() === "same-origin";
}

function timingSafeMatch(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseCookies(header) {
  const cookies = Object.create(null);
  if (typeof header !== "string" || !header) return cookies;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    cookies[key] = val;
  }
  return cookies;
}

function hasValidSessionCookie(req) {
  const cookies = parseCookies(req.headers.cookie);
  return timingSafeMatch(cookies[SESSION_COOKIE_NAME], SESSION_TOKEN);
}

function hasValidCsrfToken(req) {
  const header = req.headers["x-csrf-token"];
  return typeof header === "string" && timingSafeMatch(header, API_CSRF_TOKEN);
}

function hasJsonContentType(req) {
  const ct = String(req.headers["content-type"] || "")
    .toLowerCase()
    .split(";")[0]
    .trim();
  return ct === "application/json";
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let tooLarge = false;

    req.on("data", (chunk) => {
      if (tooLarge) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        const err = new Error("Request body too large");
        err.statusCode = 413;
        // Drain remaining request data so the client receives HTTP 413 cleanly
        req.resume();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return;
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
      if (!tooLarge) reject(err);
    });
  });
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

function sendSseChunk(client, chunk) {
  const { res } = client;
  if (res.destroyed || res.writableEnded || res.writableLength > MAX_SSE_BUFFER_BYTES) {
    client.cleanup();
    return false;
  }
  try {
    res.write(chunk);
    return true;
  } catch (_) {
    client.cleanup();
    return false;
  }
}

function sendSse(client, event, data) {
  return sendSseChunk(client, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcastSse(event, data) {
  const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of [...sseClients.values()]) {
    sendSseChunk(client, chunk);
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

  let kiteBin;
  try {
    kiteBin = resolveKiteBin();
  } catch (err) {
    console.error("Kite stream executable error:", redactLog(err.message));
    activeTokenKey = "";
    broadcastSse("status", { state: "reconnecting", auth_expired: false });
    return;
  }
  if (!kiteBin) {
    console.error("Kite stream executable not found");
    activeTokenKey = "";
    broadcastSse("status", { state: "reconnecting", auth_expired: false });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (sseClients.size > 0) syncStream();
    }, 5000);
    return;
  }

  const proc = spawn(kiteBin, args, {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: buildKiteEnv(),
  });
  streamProc = proc;

  let stdoutBuf = "";
  let droppingOversizedLine = false;
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    if (droppingOversizedLine) {
      const nlIdx = chunk.indexOf("\n");
      if (nlIdx === -1) return;
      droppingOversizedLine = false;
      chunk = chunk.slice(nlIdx + 1);
    }
    stdoutBuf += chunk;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() || "";
    if (stdoutBuf.length > MAX_STDOUT_BUF_BYTES) {
      stdoutBuf = "";
      droppingOversizedLine = true;
    }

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
      console.error("Kite stream auth error:", redactLog(streamStderrBuf));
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
        console.error("Kite stream exited with code", code, redactLog(streamStderrBuf));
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
  if (!statusInflight && statusErrorTs && now - statusErrorTs < STATUS_ERROR_COOLDOWN_MS) {
    return sendJson(res, 503, {
      ok: false,
      api_ok: false,
      auth_expired: lastAuthExpired,
      error: "Status check cooling down; retry shortly",
    });
  }
  if (!statusInflight) {
    statusInflight = (async () => {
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
        statusCache = { ts: Date.now(), data };
        statusErrorTs = 0;
        return data;
      } catch (err) {
        statusErrorTs = Date.now();
        throw err;
      } finally {
        statusInflight = null;
      }
    })();
  }
  try {
    const data = await statusInflight;
    return sendJson(res, 200, data);
  } catch (err) {
    console.error("handleStatus error:", redactLog(err.message));
    const authExpired = Boolean(err.authExpired) || isAuthError(err.message);
    const status = err.statusCode || (authExpired ? 401 : 502);
    return sendJson(res, status, {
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
  if (optionsErrorTs && now - optionsErrorTs < OPTIONS_ERROR_COOLDOWN_MS) {
    const err = new Error("Options metadata load cooling down");
    err.statusCode = 503;
    throw err;
  }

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
          isValidIsoDate(m.expiry)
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
          byExpiryMap.set(m.expiry, { strikesSet: new Set(), map: Object.create(null) });
        }
        const entry = byExpiryMap.get(m.expiry);
        const strikeKey = Number(m.strike);
        if (!Number.isFinite(strikeKey)) continue;
        entry.strikesSet.add(strikeKey);
        entry.map[`${strikeKey}|${m.instrument_type}`] = sym;
      }

      const expiries = [...byExpiryMap.keys()].sort();
      const byExpiry = Object.create(null);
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
      optionsErrorTs = 0;
      // If clients are already connected, ensure newly resolved tokens are streamed
      if (sseClients.size > 0) scheduleStreamSync();
      return data;
    } catch (err) {
      optionsErrorTs = Date.now();
      throw err;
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
    console.error("handleNiftyOptions error:", redactLog(err.message));
    const authExpired = Boolean(err.authExpired) || isAuthError(err.message);
    const status = err.statusCode || (authExpired ? 401 : 502);
    return sendJson(res, status, {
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
  if (crudeOptionsErrorTs && now - crudeOptionsErrorTs < OPTIONS_ERROR_COOLDOWN_MS) {
    const err = new Error("CRUDEOIL options metadata load cooling down");
    err.statusCode = 503;
    throw err;
  }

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
            isValidIsoDate(m.expiry)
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
          isValidIsoDate(m.expiry)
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
          byExpiryMap.set(m.expiry, { strikesSet: new Set(), map: Object.create(null) });
        }
        const entry = byExpiryMap.get(m.expiry);
        const strikeKey = Number(m.strike);
        if (!Number.isFinite(strikeKey)) continue;
        entry.strikesSet.add(strikeKey);
        entry.map[`${strikeKey}|${m.instrument_type}`] = sym;
      }

      const expiries = [...byExpiryMap.keys()].sort();
      const byExpiry = Object.create(null);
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
      crudeOptionsErrorTs = 0;
      if (sseClients.size > 0) scheduleStreamSync();
      return data;
    } catch (err) {
      crudeOptionsErrorTs = Date.now();
      throw err;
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
    console.error("handleCrudeOptions error:", redactLog(err.message));
    const authExpired = Boolean(err.authExpired) || isAuthError(err.message);
    const status = err.statusCode || (authExpired ? 401 : 502);
    return sendJson(res, status, {
      error: authExpired ? "Authentication required" : "Failed to load CRUDEOIL options",
      auth_expired: authExpired,
      expiries: [],
      byExpiry: {},
      future: null,
    });
  }
}

function handleStream(req, res, urlObj) {
  if (sseClients.size >= MAX_SSE_CLIENTS) {
    return sendJson(res, 503, { error: "Too many active stream clients" });
  }

  // Always assign clientId server-side with cryptographic entropy
  const clientId = `c-${crypto.randomBytes(16).toString("hex")}`;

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

  let cleaned = false;
  let heartbeat = null;
  const client = {
    res,
    symbols,
    subTimestamps: [],
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      if (heartbeat) clearInterval(heartbeat);
      sseClients.delete(clientId);
      if (!res.destroyed && !res.writableEnded) {
        res.destroy();
      }
      scheduleStreamSync();
    },
  };

  sseClients.set(clientId, client);

  // Send immediate snapshot of any cached quotes
  const snapshot = Object.create(null);
  for (const [sym, q] of latestQuotes.entries()) snapshot[sym] = q;
  sendSse(client, "snapshot", { clientId, quotes: snapshot });
  sendSse(client, "status", {
    state: lastAuthExpired ? "auth_expired" : "live",
    auth_expired: lastAuthExpired,
  });

  scheduleStreamSync();

  heartbeat = setInterval(() => {
    sendSseChunk(client, ": ping\n\n");
  }, 15000);

  req.on("close", () => client.cleanup());
  res.on("error", () => client.cleanup());
}

async function handleSubscribe(req, res) {
  try {
    const body = await readJsonBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendJson(res, 400, { ok: false, error: "Invalid subscription request" });
    }
    const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
    const list = Array.isArray(body.symbols) ? body.symbols : [];
    if (list.length > MAX_SYMBOLS_PER_REQUEST * 4) {
      return sendJson(res, 400, { ok: false, error: "Too many symbols in request" });
    }
    const client = sseClients.get(clientId);
    if (!client) {
      return sendJson(res, 404, { ok: false, reason: "client_not_connected" });
    }

    const now = Date.now();
    client.subTimestamps = client.subTimestamps.filter((ts) => now - ts < SUBSCRIBE_WINDOW_MS);
    if (client.subTimestamps.length >= SUBSCRIBE_MAX_IN_WINDOW) {
      return sendJson(res, 429, { ok: false, error: "Too many subscription updates" });
    }
    client.subTimestamps.push(now);

    const clean = list
      .filter((s) => typeof s === "string")
      .map((s) => s.trim())
      .filter((s) => isValidSymbol(s))
      .slice(0, MAX_SYMBOLS_PER_REQUEST);
    client.symbols = new Set(clean);
    scheduleStreamSync();
    return sendJson(res, 200, { ok: true, count: computeDesiredTokens().length });
  } catch (err) {
    const status = err.statusCode || 400;
    return sendJson(
      res,
      status,
      { ok: false, error: status === 413 ? "Request body too large" : "Invalid subscription request" },
      status === 413 ? { Connection: "close" } : {}
    );
  }
}

async function handleLogout(res) {
  try {
    const kiteBin = resolveKiteBin();
    if (!kiteBin) {
      throw new Error("kite CLI executable not found");
    }
    await new Promise((resolve, reject) => {
      execFile(
        kiteBin,
        ["auth", "logout"],
        { timeout: 10000, windowsHide: true, env: buildKiteEnv() },
        (err, stdout, stderr) => {
          if (err) {
            return reject(new Error(redactLog(stderr || err.message || "kite logout failed")));
          }
          resolve();
        }
      );
    });
    activeTokenKey = "";
    statusCache = { ts: 0, data: null };
    statusErrorTs = 0;
    optionsCache = { ts: 0, data: null };
    optionsErrorTs = 0;
    crudeOptionsCache = { ts: 0, data: null };
    crudeOptionsErrorTs = 0;
    crudeFutureToken = null;
    latestQuotes.clear();
    stopStreamProc();
    lastAuthExpired = true;
    broadcastSse("status", {
      state: "auth_expired",
      auth_expired: true,
      error: "Logged out. Run `kite auth login`.",
    });
    return sendJson(res, 200, { ok: true });
  } catch (err) {
    console.error("handleLogout error:", redactLog(err.message));
    return sendJson(res, 500, { ok: false, error: "Failed to log out" });
  }
}

async function handleOpenLogin(res) {
  const now = Date.now();
  if (lastOpenLoginTs && now - lastOpenLoginTs < OPEN_LOGIN_COOLDOWN_MS) {
    return sendJson(res, 429, {
      ok: false,
      error: "Login terminal was opened recently. Wait a few seconds before retrying.",
    });
  }
  try {
    const kiteBin = resolveKiteBin();
    if (!kiteBin) {
      return sendJson(res, 500, { ok: false, error: "kite CLI executable not found" });
    }
    const psScript =
      "& $env:KITE_BIN auth login; if ($LASTEXITCODE -ne 0) { Read-Host 'Press Enter to close' }";
    const encodedCmd = Buffer.from(psScript, "utf16le").toString("base64");

    const child = spawn(
      CMD_EXE,
      [
        "/c",
        "start",
        "Kite Auth Login",
        POWERSHELL_EXE,
        "-NoProfile",
        "-EncodedCommand",
        encodedCmd,
      ],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
        env: buildKiteEnv({ KITE_BIN: kiteBin }),
      }
    );
    child.on("error", (err) => {
      console.error("handleOpenLogin spawn error:", redactLog(err.message));
    });
    child.unref();
    lastOpenLoginTs = now;
    return sendJson(res, 200, { ok: true });
  } catch (err) {
    console.error("handleOpenLogin error:", redactLog(err.message));
    return sendJson(res, 500, { ok: false, error: "Failed to open login terminal" });
  }
}

function sanitizeLeg(rawLeg) {
  if (!rawLeg || typeof rawLeg !== "object" || Array.isArray(rawLeg)) return null;
  const expiry = typeof rawLeg.expiry === "string" ? rawLeg.expiry.trim() : "";
  if (expiry && !isValidIsoDate(expiry)) return null;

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
  if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.tabs)) {
    return null;
  }
  if (body.tabs.length < 3 || body.tabs.length > 4) return null;

  const seenIds = new Set();
  const tabs = [];
  for (const tabRows of body.tabs) {
    if (!Array.isArray(tabRows) || tabRows.length > MAX_ROWS_PER_TAB) return null;
    const cleanRows = [];
    for (const r of tabRows) {
      if (
        !r ||
        typeof r !== "object" ||
        Array.isArray(r) ||
        typeof r.id !== "string" ||
        !ROW_ID_RE.test(r.id) ||
        seenIds.has(r.id)
      ) {
        return null;
      }
      seenIds.add(r.id);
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

async function ensureRowsFileNotSymlink() {
  try {
    const st = await fs.promises.lstat(ROWS_FILE);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error("rows.json must be a regular file");
    }
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}

async function handleGetState(res) {
  try {
    const exists = await ensureRowsFileNotSymlink();
    if (!exists) {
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
    console.error("handleGetState error:", redactLog(err.message));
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
    await ensureRowsFileNotSymlink();
    const payload = JSON.stringify(clean, null, 2);
    const tmpFile = `${ROWS_FILE}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      await fs.promises.writeFile(tmpFile, payload, { encoding: "utf8", mode: 0o600 });
      await fs.promises.rename(tmpFile, ROWS_FILE);
    } catch (writeErr) {
      await fs.promises.unlink(tmpFile).catch(() => {});
      throw writeErr;
    }
    return sendJson(res, 200, { ok: true });
  } catch (err) {
    console.error("handleSaveState error:", redactLog(err.message));
    const status = err.statusCode || 500;
    return sendJson(
      res,
      status,
      {
        ok: false,
        error:
          status === 413
            ? "Request body too large"
            : status === 400
              ? "Invalid JSON body"
              : "Failed to save state",
      },
      status === 413 ? { Connection: "close" } : {}
    );
  }
}

function isInsidePublicDir(targetPath) {
  const rel = path.relative(PUBLIC_REAL_DIR, targetPath);
  return Boolean(rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function serveStatic(req, res, urlObj) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, {
      ...SECURITY_HEADERS,
      Allow: "GET, HEAD",
      "Content-Type": "text/plain; charset=utf-8",
    });
    return res.end("Method Not Allowed");
  }

  let reqPath;
  try {
    reqPath = decodeURIComponent(urlObj.pathname);
  } catch (_) {
    res.writeHead(400, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Bad Request");
  }
  if (reqPath.includes("\0") || reqPath.includes("\\")) {
    res.writeHead(400, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Bad Request");
  }
  if (reqPath === "/") reqPath = "/index.html";

  const resolved = path.resolve(PUBLIC_REAL_DIR, "." + path.posix.normalize("/" + reqPath));
  if (!isInsidePublicDir(resolved)) {
    res.writeHead(403, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Forbidden");
  }

  fs.realpath(resolved, (rpErr, realPath) => {
    if (rpErr) {
      res.writeHead(rpErr.code === "ENOENT" ? 404 : 500, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/plain; charset=utf-8",
      });
      return res.end(rpErr.code === "ENOENT" ? "Not Found" : "Internal Server Error");
    }
    if (!isInsidePublicDir(realPath)) {
      res.writeHead(403, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Forbidden");
    }
    fs.readFile(realPath, (err, data) => {
      if (err) {
        res.writeHead(err.code === "ENOENT" ? 404 : err.code === "EISDIR" ? 403 : 500, {
          ...SECURITY_HEADERS,
          "Content-Type": "text/plain; charset=utf-8",
        });
        return res.end(
          err.code === "ENOENT"
            ? "Not Found"
            : err.code === "EISDIR"
              ? "Forbidden"
              : "Internal Server Error"
        );
      }
      const ext = path.extname(realPath).toLowerCase();
      const headers = {
        ...SECURITY_HEADERS,
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Cache-Control": [".html", ".js", ".css"].includes(ext) ? "no-cache" : "public, max-age=300",
      };

      const isIndexHtml = path.relative(PUBLIC_REAL_DIR, realPath).toLowerCase() === "index.html";
      if (isIndexHtml) {
        headers["Cache-Control"] = "no-store";
        headers["Set-Cookie"] = `${SESSION_COOKIE_NAME}=${SESSION_TOKEN}; HttpOnly; SameSite=Strict; Path=/`;
        const html = data
          .toString("utf8")
          .replace(
            '<meta name="csrf-token" content="" />',
            `<meta name="csrf-token" content="${API_CSRF_TOKEN}" />`
          );
        const body = Buffer.from(html, "utf8");
        res.writeHead(200, headers);
        return res.end(req.method === "HEAD" ? undefined : body);
      }

      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : data);
    });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!isAllowedHost(req)) {
      return sendJson(res, 403, { error: "Forbidden host" });
    }
    const urlObj = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const isApi = urlObj.pathname.startsWith("/api/");

    if (isApi) {
      if (!isAllowedFetchSite(req) || !isAllowedOrigin(req)) {
        return sendJson(res, 403, { error: "Forbidden cross-origin request" });
      }
      if (!hasValidSessionCookie(req)) {
        return sendJson(res, 403, { error: "Session expired; reload the page." });
      }
      if (req.method === "POST") {
        if (!hasJsonContentType(req)) {
          return sendJson(res, 415, { error: "Content-Type must be application/json" });
        }
        if (!hasValidCsrfToken(req)) {
          return sendJson(res, 403, { error: "Invalid CSRF token; reload the page." });
        }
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
    if (isApi) {
      return sendJson(res, 404, { error: "Not found" });
    }
    return serveStatic(req, res, urlObj);
  } catch (err) {
    console.error("Unhandled request error:", redactLog(err.message));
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
  let resolvedInfo = "not found";
  try {
    resolvedInfo = resolveKiteBin() || "not found";
  } catch (err) {
    resolvedInfo = `invalid (${redactLog(err.message)})`;
  }
  console.log(`Using kite CLI: ${resolvedInfo}`);
});
