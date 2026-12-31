(() => {
  "use strict";

  const STORAGE_KEY_V1 = "kite_nifty_opts_minimal_v1";
  const STORAGE_KEY_TABS = "kite_nifty_opts_tabs_v2";
  const TOP_INDICES = ["NSE:NIFTY 50", "NSE:NIFTY BANK"];
  const TAB_COUNT = 4;
  const CRUDE_TAB_INDEX = 3;
  const MAX_ROWS_PER_TAB = 200;
  const ROW_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
  const EXPIRY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const STRIKE_RE = /^\d{1,10}(\.\d{1,4})?$/;
  const hasOwn = Object.prototype.hasOwnProperty;
  const csrfMeta = document.querySelector('meta[name="csrf-token"]');
  const csrfToken = csrfMeta ? csrfMeta.getAttribute("content") || "" : "";

  let clientId = "";
  let optionsMeta = { expiries: [], byExpiry: Object.create(null) };
  let crudeOptionsMeta = { expiries: [], byExpiry: Object.create(null), future: null };
  let tabState = loadTabState();
  let activeTab = tabState.activeTab;
  let priceMode = normalizePriceMode(tabState.priceMode);
  let rows = tabState.tabs[activeTab];
  let quotes = Object.create(null);
  let prevPrices = Object.create(null);
  let eventSource = null;
  let lastSentSubKey = "";
  let saveFileTimer = null;

  function apiPostHeaders() {
    return {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    };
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

  function sanitizeState(rawState) {
    if (!rawState || typeof rawState !== "object" || Array.isArray(rawState) || !Array.isArray(rawState.tabs)) {
      return null;
    }
    if (rawState.tabs.length < 3 || rawState.tabs.length > TAB_COUNT) return null;

    const seenIds = new Set();
    const tabs = [];
    for (const tabRows of rawState.tabs) {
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

    const activeIdx =
      Number.isInteger(rawState.activeTab) && rawState.activeTab >= 0 && rawState.activeTab < tabs.length
        ? rawState.activeTab
        : 0;
    return {
      activeTab: activeIdx,
      priceMode: normalizePriceMode(rawState.priceMode),
      tabs: ensureFourTabs(tabs),
    };
  }

  function toNullProtoMap(obj) {
    const out = Object.create(null);
    if (!obj || typeof obj !== "object") return out;
    for (const [key, val] of Object.entries(obj)) {
      out[key] = val;
    }
    return out;
  }

  function sanitizeOptionsMeta(rawMeta, includeFuture = false) {
    const expiries = Array.isArray(rawMeta && rawMeta.expiries)
      ? rawMeta.expiries.filter((exp) => isValidIsoDate(exp))
      : [];
    const byExpiry = Object.create(null);
    const rawByExpiry = rawMeta && typeof rawMeta.byExpiry === "object" ? rawMeta.byExpiry : null;
    if (rawByExpiry) {
      for (const exp of expiries) {
        if (!hasOwn.call(rawByExpiry, exp)) continue;
        const entry = rawByExpiry[exp];
        if (!entry || typeof entry !== "object") continue;
        byExpiry[exp] = {
          strikes: Array.isArray(entry.strikes) ? entry.strikes : [],
          map: toNullProtoMap(entry.map),
        };
      }
    }
    const clean = { expiries, byExpiry };
    if (includeFuture) {
      clean.future = rawMeta && rawMeta.future && typeof rawMeta.future === "object" ? rawMeta.future : null;
    }
    return clean;
  }

  const tabsBar = document.getElementById("tabsBar");
  const pageTitle = document.getElementById("pageTitle");
  const pageSubtitle = document.getElementById("pageSubtitle");
  const optThead = document.querySelector(".opt-table thead");
  const bulkRow = document.getElementById("bulkRow");
  const rowsBody = document.getElementById("rowsBody");
  const datalistsHost = document.getElementById("datalistsHost");
  const addRowBtn = document.getElementById("addRowBtn");
  const statusPill = document.getElementById("statusPill");
  const statusText = document.getElementById("statusText");
  const lastUpdated = document.getElementById("lastUpdated");
  const authBanner = document.getElementById("authBanner");
  const openLoginBtn = document.getElementById("openLoginBtn");
  const copyAuthCmdBtn = document.getElementById("copyAuthCmdBtn");
  const retryAuthBtn = document.getElementById("retryAuthBtn");
  const logoutBtn = document.getElementById("logoutBtn");

  const idxNiftyWrap = document.getElementById("idxNiftyWrap");
  const idxNiftyPrice = document.getElementById("idxNiftyPrice");
  const idxNiftyChange = document.getElementById("idxNiftyChange");
  const idxBankWrap = document.getElementById("idxBankWrap");
  const idxBankPrice = document.getElementById("idxBankPrice");
  const idxBankChange = document.getElementById("idxBankChange");
  const idxCrudeWrap = document.getElementById("idxCrudeWrap");
  const idxCrudeLabel = document.getElementById("idxCrudeLabel");
  const idxCrudePrice = document.getElementById("idxCrudePrice");
  const idxCrudeChange = document.getElementById("idxCrudeChange");

  function isCrudeTab(tabIdx = activeTab) {
    return tabIdx === CRUDE_TAB_INDEX;
  }

  function getMetaForTab(tabIdx = activeTab) {
    return isCrudeTab(tabIdx) ? crudeOptionsMeta : optionsMeta;
  }

  function getCrudeFutureSymbol() {
    return crudeOptionsMeta.future && crudeOptionsMeta.future.symbol ? crudeOptionsMeta.future.symbol : "";
  }

  function getDatalistId(exp, tabIdx = activeTab) {
    if (!exp) return "";
    return isCrudeTab(tabIdx) ? `strikes-crude-${exp}` : `strikes-nifty-${exp}`;
  }

  function uid() {
    return "r-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
  }

  function makeLeg(expiry = "", strike = "", type = "CE") {
    return { expiry, strike, type };
  }

  function defaultRows(tabIdx = activeTab) {
    const meta = getMetaForTab(tabIdx);
    const exp = (meta && meta.expiries && meta.expiries[0]) || "";
    return [
      { id: uid(), a: makeLeg(exp, "", "CE"), b: makeLeg(exp, "", "PE") },
    ];
  }

  function ensureFourTabs(tabs) {
    const out = Array.isArray(tabs) ? tabs.slice(0, TAB_COUNT) : [];
    while (out.length < TAB_COUNT) {
      out.push([{ id: uid(), a: makeLeg("", "", "CE"), b: makeLeg("", "", "PE") }]);
    }
    return out;
  }

  function normalizePriceMode(raw) {
    const valid = new Set(["ltp", "bid", "ask"]);
    return {
      a: raw && typeof raw.a === "string" && valid.has(raw.a) ? raw.a : "ltp",
      b: raw && typeof raw.b === "string" && valid.has(raw.b) ? raw.b : "ltp",
    };
  }

  function loadTabState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY_TABS));
      const clean = sanitizeState(saved);
      if (clean) return clean;
    } catch (_) {}

    // Migrate existing rows from v1 into Tab 1 (validated)
    let tab0 = null;
    try {
      const old = JSON.parse(localStorage.getItem(STORAGE_KEY_V1));
      if (Array.isArray(old) && old.length > 0 && old.length <= MAX_ROWS_PER_TAB) {
        const seen = new Set();
        const migrated = [];
        for (const r of old) {
          if (!r || typeof r !== "object" || typeof r.id !== "string" || !ROW_ID_RE.test(r.id) || seen.has(r.id)) {
            continue;
          }
          const a = sanitizeLeg(r.a);
          const b = sanitizeLeg(r.b);
          if (!a || !b) continue;
          seen.add(r.id);
          migrated.push({ id: r.id, a, b });
        }
        if (migrated.length > 0) tab0 = migrated;
      }
    } catch (_) {}

    return {
      activeTab: 0,
      priceMode: { a: "ltp", b: "ltp" },
      tabs: [
        tab0 || [
          { id: uid(), a: makeLeg("", "", "CE"), b: makeLeg("", "", "PE") },
          { id: uid(), a: makeLeg("", "", "CE"), b: makeLeg("", "", "CE") },
        ],
        [{ id: uid(), a: makeLeg("", "", "CE"), b: makeLeg("", "", "PE") }],
        [{ id: uid(), a: makeLeg("", "", "CE"), b: makeLeg("", "", "PE") }],
        [{ id: uid(), a: makeLeg("", "", "CE"), b: makeLeg("", "", "PE") }],
      ],
    };
  }

  function persistStateToFile() {
    clearTimeout(saveFileTimer);
    saveFileTimer = setTimeout(async () => {
      try {
        const res = await fetch("/api/state", {
          method: "POST",
          headers: apiPostHeaders(),
          body: JSON.stringify(tabState),
        });
        if (res.status === 403) {
          setStatus("error", "Session reset — reload page");
        }
      } catch (_) {}
    }, 200);
  }

  function saveRows() {
    tabState.activeTab = activeTab;
    tabState.priceMode = priceMode;
    tabState.tabs[activeTab] = rows;
    localStorage.setItem(STORAGE_KEY_TABS, JSON.stringify(tabState));
    persistStateToFile();
  }

  async function loadSavedStateFromFile() {
    try {
      const res = await fetch("/api/state", { cache: "no-store" });
      if (res.status === 403) {
        setStatus("error", "Session reset — reload page");
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      const clean = data && data.exists ? sanitizeState(data.state) : null;
      if (clean) {
        tabState = clean;
        activeTab = clean.activeTab;
        priceMode = clean.priceMode;
        rows = tabState.tabs[activeTab];
        localStorage.setItem(STORAGE_KEY_TABS, JSON.stringify(tabState));
        ensureDefaultExpiries();
        updateTabButtons();
        syncPriceModeControls();
        renderTable();
        pushSubscription();
      } else {
        // Seed rows.json on first run with current browser state
        persistStateToFile();
      }
    } catch (_) {}
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => {
      switch (ch) {
        case "&": return "&amp;";
        case "<": return "&lt;";
        case ">": return "&gt;";
        case '"': return "&quot;";
        case "'": return "&#39;";
        default: return ch;
      }
    });
  }

  function fmt(val) {
    if (!Number.isFinite(val)) return "--";
    return val.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtSigned(val) {
    if (!Number.isFinite(val)) return "--";
    return (val > 0 ? "+" : val < 0 ? "−" : "") + fmt(Math.abs(val));
  }

  function fmtExpiryLabel(iso) {
    if (!iso) return "Expiry";
    const [y, m, d] = iso.split("-");
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const mon = months[Number(m) - 1] || m;
    return `${d} ${mon} ${y.slice(2)}`;
  }

  function setStatus(state, text) {
    statusPill.classList.remove("live", "error");
    if (state) statusPill.classList.add(state);
    statusText.textContent = text;
  }

  function setAuthExpired(expired) {
    authBanner.hidden = !expired;
    if (logoutBtn) logoutBtn.hidden = expired;
  }

  function flash(el, next, prev) {
    if (!el || prev === undefined || next === prev) return;
    el.classList.remove("flash-up", "flash-down");
    void el.offsetWidth;
    el.classList.add(next > prev ? "flash-up" : "flash-down");
  }

  function resolveSymbol(leg, tabIdx = activeTab) {
    if (!leg || !leg.expiry || !leg.strike || !leg.type) return null;
    const meta = getMetaForTab(tabIdx);
    if (!hasOwn.call(meta.byExpiry, leg.expiry)) return null;
    const entry = meta.byExpiry[leg.expiry];
    if (!entry || !entry.map) return null;
    const strikeNum = Number(leg.strike);
    if (!Number.isFinite(strikeNum)) return null;
    const key = `${strikeNum}|${leg.type}`;
    return hasOwn.call(entry.map, key) ? entry.map[key] || null : null;
  }

  function getQuotePrice(q, mode) {
    if (!q) return null;
    if (mode === "bid") return Number.isFinite(q.bid) && q.bid > 0 ? q.bid : null;
    if (mode === "ask") return Number.isFinite(q.ask) && q.ask > 0 ? q.ask : null;
    return Number.isFinite(q.last_price) ? q.last_price : null;
  }

  function getLegMode(leg, side) {
    const m = leg && typeof leg.priceMode === "string" ? leg.priceMode : "";
    if (m === "ltp" || m === "bid" || m === "ask") return m;
    return priceMode[side];
  }

  function getLegPrice(leg, side) {
    const sym = resolveSymbol(leg);
    if (!sym || !quotes[sym]) return null;
    return getQuotePrice(quotes[sym], getLegMode(leg, side));
  }

  function syncPriceModeControls() {
    if (!optThead) return;
    for (const side of ["a", "b"]) {
      const modes = [...new Set(rows.map((r) => getLegMode(r[side], side)))];
      const sharedMode = modes.length === 1 ? modes[0] : "";
      optThead.querySelectorAll(`.pm-btn[data-pm-side="${side}"]`).forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.pmMode === sharedMode);
      });
    }
  }

  function buildDatalists() {
    const niftyLists = optionsMeta.expiries
      .map((exp) => {
        const entry = hasOwn.call(optionsMeta.byExpiry, exp) ? optionsMeta.byExpiry[exp] : null;
        const strikes = entry && Array.isArray(entry.strikes) ? entry.strikes : [];
        return `<datalist id="strikes-nifty-${escapeHtml(exp)}">${strikes
          .map((s) => `<option value="${escapeHtml(s)}"></option>`)
          .join("")}</datalist>`;
      })
      .join("");
    const crudeLists = crudeOptionsMeta.expiries
      .map((exp) => {
        const entry = hasOwn.call(crudeOptionsMeta.byExpiry, exp) ? crudeOptionsMeta.byExpiry[exp] : null;
        const strikes = entry && Array.isArray(entry.strikes) ? entry.strikes : [];
        return `<datalist id="strikes-crude-${escapeHtml(exp)}">${strikes
          .map((s) => `<option value="${escapeHtml(s)}"></option>`)
          .join("")}</datalist>`;
      })
      .join("");
    datalistsHost.innerHTML = niftyLists + crudeLists;
  }

  function syncBulkControls() {
    if (!bulkRow) return;
    const meta = getMetaForTab(activeTab);
    for (const side of ["a", "b"]) {
      const sel = bulkRow.querySelector(`select[data-bulk-side="${side}"][data-bulk-field="expiry"]`);
      if (sel) {
        const expValues = [...new Set(rows.map((r) => r[side].expiry).filter(Boolean))];
        const sharedExp = expValues.length === 1 && rows.every((r) => r[side].expiry === expValues[0]) ? expValues[0] : "";
        const mixedOpt = expValues.length > 1 ? `<option value="" selected disabled>Mixed expiries</option>` : "";
        const expOpts = meta.expiries.length
          ? meta.expiries
              .map(
                (exp) =>
                  `<option value="${escapeHtml(exp)}" ${sharedExp === exp ? "selected" : ""}>${escapeHtml(fmtExpiryLabel(exp))}</option>`
              )
              .join("")
          : `<option value="">Loading…</option>`;
        sel.innerHTML = mixedOpt + expOpts;
      }

      const types = [...new Set(rows.map((r) => r[side].type))];
      const sharedType = types.length === 1 ? types[0] : "";
      bulkRow.querySelectorAll(`.bulk-type-btn[data-bulk-side="${side}"]`).forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.bulkType === sharedType);
      });
    }
  }

  function ensureDefaultExpiries() {
    let changed = false;
    tabState.tabs.forEach((tabRows, tabIdx) => {
      const meta = getMetaForTab(tabIdx);
      const firstExp = meta.expiries[0] || "";
      if (!firstExp) return;
      for (const r of tabRows) {
        if (!r.a.expiry) { r.a.expiry = firstExp; changed = true; }
        if (!r.b.expiry) { r.b.expiry = firstExp; changed = true; }
      }
    });
    if (changed) saveRows();
  }

  function updateTabButtons() {
    tabsBar.querySelectorAll(".tab-btn").forEach((btn) => {
      const isAct = Number(btn.dataset.tab) === activeTab;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-selected", String(isAct));
    });
    if (pageTitle && pageSubtitle) {
      if (isCrudeTab()) {
        pageTitle.textContent = "MCX CRUDEOIL Options Difference";
        pageSubtitle.textContent = "Pick CRUDEOIL Expiry, Strike, and CE / PE in both columns to see the live difference (A − B).";
      } else {
        pageTitle.textContent = "NFO NIFTY Options Difference";
        pageSubtitle.textContent = "Pick Expiry, Strike, and CE / PE in both columns to see the live difference (A − B).";
      }
    }
  }

  function buildLegHtml(rowId, side, leg) {
    const safeRowId = escapeHtml(rowId);
    const safeSide = escapeHtml(side);
    const meta = getMetaForTab(activeTab);
    const expiryOptions = meta.expiries.length
      ? meta.expiries
          .map(
            (exp) =>
              `<option value="${escapeHtml(exp)}" ${leg.expiry === exp ? "selected" : ""}>${escapeHtml(fmtExpiryLabel(exp))}</option>`
          )
          .join("")
      : `<option value="">Loading…</option>`;

    const listId = escapeHtml(getDatalistId(leg.expiry, activeTab));
    return `
      <div class="opt-cell">
        <div class="opt-controls">
          <select class="opt-select" data-row="${safeRowId}" data-side="${safeSide}" data-field="expiry" aria-label="Expiry">
            ${expiryOptions}
          </select>
          <input
            type="number"
            step="50"
            class="opt-strike"
            data-row="${safeRowId}"
            data-side="${safeSide}"
            data-field="strike"
            list="${listId}"
            value="${escapeHtml(leg.strike)}"
            placeholder="Strike"
            aria-label="Strike"
          />
          <div class="type-toggle">
            <button type="button" class="type-btn ce ${leg.type === "CE" ? "active" : ""}" data-row="${safeRowId}" data-side="${safeSide}" data-type="CE">CE</button>
            <button type="button" class="type-btn pe ${leg.type === "PE" ? "active" : ""}" data-row="${safeRowId}" data-side="${safeSide}" data-type="PE">PE</button>
          </div>
        </div>
        <div class="opt-price-row">
          <span class="opt-symbol" id="sym-${safeRowId}-${safeSide}">Enter strike</span>
          <span class="opt-ltp-wrap">
            <span class="leg-pm-toggle" role="group" aria-label="Price source">
              <button type="button" class="leg-pm-btn ltp ${getLegMode(leg, side) === "ltp" ? "active" : ""}" data-row="${safeRowId}" data-side="${safeSide}" data-pm-mode="ltp" title="Use Last Traded Price">LTP</button>
              <button type="button" class="leg-pm-btn bid ${getLegMode(leg, side) === "bid" ? "active" : ""}" data-row="${safeRowId}" data-side="${safeSide}" data-pm-mode="bid" title="Use Top Bid Price">Bid</button>
              <button type="button" class="leg-pm-btn ask ${getLegMode(leg, side) === "ask" ? "active" : ""}" data-row="${safeRowId}" data-side="${safeSide}" data-pm-mode="ask" title="Use Top Ask Price">Ask</button>
            </span>
            <span class="opt-ltp" id="ltp-${safeRowId}-${safeSide}">--</span>
          </span>
        </div>
      </div>
    `;
  }

  function renderTable() {
    rowsBody.innerHTML = rows
      .map((r, i) => {
        const safeId = escapeHtml(r.id);
        return `
          <tr data-row-id="${safeId}">
            <td class="col-num">${i + 1}</td>
            <td>${buildLegHtml(r.id, "a", r.a)}</td>
            <td>${buildLegHtml(r.id, "b", r.b)}</td>
            <td class="col-diff num" id="diff-${safeId}">
              <span class="diff-val">--</span>
              <span class="diff-pct"></span>
            </td>
            <td class="col-act">
              <button type="button" class="del-btn" data-del="${safeId}" title="Delete row">✕</button>
            </td>
          </tr>
        `;
      })
      .join("");
    syncPriceModeControls();
    syncBulkControls();
    updateValues();
  }

  function updateTopIndices() {
    const nifty = quotes["NSE:NIFTY 50"];
    const bank = quotes["NSE:NIFTY BANK"];
    if (nifty) {
      const cls = nifty.change >= 0 ? "positive" : "negative";
      idxNiftyPrice.textContent = fmt(nifty.last_price);
      idxNiftyPrice.className = `index-price ${cls}`;
      idxNiftyChange.textContent = `${fmtSigned(nifty.change)} (${fmtSigned(nifty.change_pct)}%)`;
      idxNiftyChange.className = `index-change ${cls}`;
      flash(idxNiftyWrap, nifty.last_price, prevPrices["NSE:NIFTY 50"]);
    }
    if (bank) {
      const cls = bank.change >= 0 ? "positive" : "negative";
      idxBankPrice.textContent = fmt(bank.last_price);
      idxBankPrice.className = `index-price ${cls}`;
      idxBankChange.textContent = `${fmtSigned(bank.change)} (${fmtSigned(bank.change_pct)}%)`;
      idxBankChange.className = `index-change ${cls}`;
      flash(idxBankWrap, bank.last_price, prevPrices["NSE:NIFTY BANK"]);
    }
    const crudeSym = getCrudeFutureSymbol();
    if (crudeSym && idxCrudeLabel && idxCrudePrice && idxCrudeChange) {
      idxCrudeLabel.textContent = crudeOptionsMeta.future.tradingsymbol || "CRUDEOIL";
      const crude = quotes[crudeSym];
      if (crude) {
        const cls = crude.change >= 0 ? "positive" : "negative";
        idxCrudePrice.textContent = fmt(crude.last_price);
        idxCrudePrice.className = `index-price ${cls}`;
        idxCrudeChange.textContent = `${fmtSigned(crude.change)} (${fmtSigned(crude.change_pct)}%)`;
        idxCrudeChange.className = `index-change ${cls}`;
        flash(idxCrudeWrap, crude.last_price, prevPrices[crudeSym]);
      }
    }
  }

  function updateValues() {
    for (const r of rows) {
      for (const side of ["a", "b"]) {
        const leg = r[side];
        const mode = getLegMode(leg, side);
        const symEl = document.getElementById(`sym-${r.id}-${side}`);
        const ltpEl = document.getElementById(`ltp-${r.id}-${side}`);
        if (!symEl || !ltpEl) continue;

        if (!leg.strike) {
          symEl.textContent = "Enter strike";
          symEl.className = "opt-symbol";
          ltpEl.textContent = "--";
          continue;
        }
        const sym = resolveSymbol(leg);
        if (!sym) {
          symEl.textContent = "Contract not found";
          symEl.className = "opt-symbol invalid";
          ltpEl.textContent = "--";
          continue;
        }
        symEl.textContent = sym.replace(/^(NFO|MCX):/, "");
        symEl.className = "opt-symbol";
        const q = quotes[sym];
        if (q) {
          const val = getQuotePrice(q, mode);
          if (val !== null) {
            ltpEl.textContent = fmt(val);
            const prev = prevPrices[`${sym}|${mode}`];
            flash(ltpEl, val, prev);
          } else {
            ltpEl.textContent = "--";
          }
        } else {
          ltpEl.textContent = "…";
        }
      }

      const pA = getLegPrice(r.a, "a");
      const pB = getLegPrice(r.b, "b");
      const diffEl = document.getElementById(`diff-${r.id}`);
      if (!diffEl) continue;

      if (pA !== null && pB !== null) {
        const diff = pA - pB;
        const pct = pB !== 0 ? (diff / pB) * 100 : null;
        const cls = diff > 0 ? "positive" : diff < 0 ? "negative" : "";
        diffEl.innerHTML = `
          <span class="diff-val ${cls}">${fmtSigned(diff)}</span>
          <span class="diff-pct ${cls}">${pct !== null ? `${fmtSigned(pct)}%` : ""}</span>
        `;
      } else {
        diffEl.innerHTML = `<span class="diff-val empty">--</span><span class="diff-pct"></span>`;
      }
    }
  }

  function getActiveSymbols() {
    const set = new Set(TOP_INDICES);
    const crudeSym = getCrudeFutureSymbol();
    if (crudeSym) set.add(crudeSym);
    tabState.tabs.forEach((tabRows, tabIdx) => {
      for (const r of tabRows) {
        const sA = resolveSymbol(r.a, tabIdx);
        const sB = resolveSymbol(r.b, tabIdx);
        if (sA) set.add(sA);
        if (sB) set.add(sB);
      }
    });
    return [...set].sort();
  }

  async function pushSubscription() {
    if (!clientId) return;
    const symbols = getActiveSymbols();
    const key = symbols.join(",");
    if (key === lastSentSubKey) return;
    lastSentSubKey = key;

    try {
      const res = await fetch("/api/subscribe", {
        method: "POST",
        headers: apiPostHeaders(),
        body: JSON.stringify({ clientId, symbols }),
      });
      if (res.status === 403) {
        setStatus("error", "Session reset — reload page");
      }
    } catch (_) {}
  }

  function connectStream() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }

    clientId = "";
    const symbols = getActiveSymbols();
    lastSentSubKey = symbols.join(",");
    const url = `/api/stream?symbols=${encodeURIComponent(symbols.join(","))}`;
    setStatus("", "Connecting WS…");

    const es = new EventSource(url);
    eventSource = es;

    es.addEventListener("snapshot", (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data && typeof data.clientId === "string" && data.clientId) {
          clientId = data.clientId;
          pushSubscription();
        }
        if (data && data.quotes && typeof data.quotes === "object") {
          for (const [sym, q] of Object.entries(data.quotes)) {
            quotes[sym] = q;
          }
          updateTopIndices();
          updateValues();
        }
      } catch (_) {}
    });

    es.addEventListener("status", (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.auth_expired || data.state === "auth_expired") {
          setAuthExpired(true);
          setStatus("error", "Auth Required");
        } else if (data.state === "reconnecting") {
          setStatus("", "Reconnecting WS…");
        } else if (data.state === "live") {
          setAuthExpired(false);
          setStatus("live", "LIVE • WS");
        }
      } catch (_) {}
    });

    es.addEventListener("tick", (ev) => {
      try {
        const tick = JSON.parse(ev.data);
        if (!tick || !tick.symbol) return;
        const prev = quotes[tick.symbol];
        prevPrices[tick.symbol] = prev ? prev.last_price : undefined;
        prevPrices[`${tick.symbol}|ltp`] = prev ? prev.last_price : undefined;
        prevPrices[`${tick.symbol}|bid`] = prev && prev.bid !== null ? prev.bid : undefined;
        prevPrices[`${tick.symbol}|ask`] = prev && prev.ask !== null ? prev.ask : undefined;
        quotes[tick.symbol] = tick;

        setAuthExpired(false);
        setStatus("live", "LIVE • WS");
        lastUpdated.textContent = new Date().toLocaleTimeString("en-IN", { hour12: false });

        if (
          tick.symbol === "NSE:NIFTY 50" ||
          tick.symbol === "NSE:NIFTY BANK" ||
          tick.symbol === getCrudeFutureSymbol()
        ) {
          updateTopIndices();
        } else {
          updateValues();
        }
      } catch (_) {}
    });

    es.onerror = () => {
      setStatus("", "Reconnecting WS…");
    };
  }

  async function loadOptionsMetadata() {
    try {
      const [niftyRes, crudeRes] = await Promise.all([
        fetch("/api/nifty-options", { cache: "no-store" }),
        fetch("/api/crude-options", { cache: "no-store" }),
      ]);
      const niftyData = await niftyRes.json();
      const crudeData = await crudeRes.json();

      if (niftyRes.status === 403 || crudeRes.status === 403) {
        setStatus("error", "Session reset — reload page");
        return;
      }

      if (
        niftyRes.status === 401 ||
        niftyData.auth_expired ||
        crudeRes.status === 401 ||
        crudeData.auth_expired
      ) {
        setAuthExpired(true);
        setStatus("error", "Auth Required");
        return;
      }

      if (niftyRes.ok) optionsMeta = sanitizeOptionsMeta(niftyData, false);
      if (crudeRes.ok) crudeOptionsMeta = sanitizeOptionsMeta(crudeData, true);

      buildDatalists();
      ensureDefaultExpiries();
      updateTopIndices();
      renderTable();
      pushSubscription();
    } catch (_) {
      setStatus("error", "Offline");
    }
  }

  // Events
  if (optThead) {
    optThead.addEventListener("click", (e) => {
      const btn = e.target.closest(".pm-btn");
      if (!btn) return;
      const side = btn.dataset.pmSide;
      const mode = btn.dataset.pmMode;
      if ((side !== "a" && side !== "b") || !["ltp", "bid", "ask"].includes(mode)) return;
      priceMode[side] = mode;
      for (const r of rows) {
        r[side].priceMode = mode;
      }
      saveRows();
      renderTable();
    });
  }

  if (bulkRow) {
    bulkRow.addEventListener("change", (e) => {
      const sel = e.target.closest("select[data-bulk-field='expiry']");
      if (!sel || !sel.value) return;
      const side = sel.dataset.bulkSide;
      if (side !== "a" && side !== "b") return;
      const meta = getMetaForTab(activeTab);
      if (!meta.expiries.includes(sel.value)) return;
      for (const r of rows) {
        r[side].expiry = sel.value;
      }
      saveRows();
      renderTable();
      pushSubscription();
    });

    bulkRow.addEventListener("click", (e) => {
      const typeBtn = e.target.closest(".bulk-type-btn");
      if (typeBtn) {
        const side = typeBtn.dataset.bulkSide;
        const nextType = typeBtn.dataset.bulkType;
        if ((side !== "a" && side !== "b") || (nextType !== "CE" && nextType !== "PE")) return;
        for (const r of rows) {
          r[side].type = nextType;
        }
        saveRows();
        renderTable();
        pushSubscription();
        return;
      }

      const stepBtn = e.target.closest(".step-btn[data-bulk-shift]");
      if (stepBtn) {
        const side = stepBtn.dataset.bulkSide;
        if (side !== "a" && side !== "b") return;
        const delta = Number(stepBtn.dataset.bulkShift);
        if (!Number.isFinite(delta)) return;
        let changed = false;
        for (const r of rows) {
          const raw = String(r[side].strike ?? "").trim();
          if (!raw) continue;
          const num = Number(raw);
          if (!Number.isFinite(num)) continue;
          const next = Math.max(0, num + delta);
          if (String(next) !== raw) {
            r[side].strike = String(next);
            changed = true;
          }
        }
        if (changed) {
          saveRows();
          renderTable();
          pushSubscription();
        }
      }
    });
  }

  tabsBar.addEventListener("click", (e) => {
    const btn = e.target.closest(".tab-btn");
    if (!btn) return;
    const nextTab = Number(btn.dataset.tab);
    if (!Number.isInteger(nextTab) || nextTab === activeTab) return;
    saveRows();
    activeTab = nextTab;
    rows = tabState.tabs[activeTab];
    tabState.activeTab = activeTab;
    localStorage.setItem(STORAGE_KEY_TABS, JSON.stringify(tabState));
    persistStateToFile();
    updateTabButtons();
    renderTable();
  });

  addRowBtn.addEventListener("click", () => {
    const meta = getMetaForTab(activeTab);
    const exp = meta.expiries[0] || "";
    rows.push({ id: uid(), a: makeLeg(exp, "", "CE"), b: makeLeg(exp, "", "PE") });
    saveRows();
    renderTable();
  });

  rowsBody.addEventListener("change", (e) => {
    const sel = e.target.closest("select[data-field='expiry']");
    if (sel) {
      const side = sel.dataset.side;
      if (side !== "a" && side !== "b") return;
      const meta = getMetaForTab(activeTab);
      if (sel.value && !meta.expiries.includes(sel.value)) return;
      const row = rows.find((r) => r.id === sel.dataset.row);
      if (!row) return;
      row[side].expiry = sel.value;
      saveRows();
      const strikeInput = rowsBody.querySelector(
        `input[data-row="${CSS.escape(sel.dataset.row)}"][data-side="${CSS.escape(side)}"][data-field="strike"]`
      );
      if (strikeInput) strikeInput.setAttribute("list", getDatalistId(sel.value, activeTab));
      syncBulkControls();
      updateValues();
      pushSubscription();
    }
  });

  rowsBody.addEventListener("input", (e) => {
    const input = e.target.closest("input[data-field='strike']");
    if (!input) return;
    const side = input.dataset.side;
    if (side !== "a" && side !== "b") return;
    const row = rows.find((r) => r.id === input.dataset.row);
    if (!row) return;
    row[side].strike = input.value.trim();
    saveRows();
    updateValues();
    if (resolveSymbol(row[side])) pushSubscription();
  });

  rowsBody.addEventListener("click", (e) => {
    const pmBtn = e.target.closest(".leg-pm-btn");
    if (pmBtn) {
      const row = rows.find((r) => r.id === pmBtn.dataset.row);
      if (!row) return;
      const side = pmBtn.dataset.side;
      const mode = pmBtn.dataset.pmMode;
      if ((side !== "a" && side !== "b") || !["ltp", "bid", "ask"].includes(mode)) return;
      row[side].priceMode = mode;
      saveRows();
      const wrap = pmBtn.parentElement;
      wrap.querySelectorAll(".leg-pm-btn").forEach((b) => b.classList.remove("active"));
      pmBtn.classList.add("active");
      syncPriceModeControls();
      updateValues();
      return;
    }

    const typeBtn = e.target.closest(".type-btn");
    if (typeBtn) {
      const row = rows.find((r) => r.id === typeBtn.dataset.row);
      if (!row) return;
      const side = typeBtn.dataset.side;
      const nextType = typeBtn.dataset.type;
      if ((side !== "a" && side !== "b") || (nextType !== "CE" && nextType !== "PE")) return;
      row[side].type = nextType;
      saveRows();
      const wrap = typeBtn.parentElement;
      wrap.querySelectorAll(".type-btn").forEach((b) => b.classList.remove("active"));
      typeBtn.classList.add("active");
      syncBulkControls();
      updateValues();
      pushSubscription();
      return;
    }

    const delBtn = e.target.closest(".del-btn");
    if (delBtn) {
      const id = delBtn.dataset.del;
      if (rows.length === 1) {
        rows = defaultRows();
      } else {
        rows = rows.filter((r) => r.id !== id);
      }
      saveRows();
      renderTable();
      pushSubscription();
    }
  });

  openLoginBtn.addEventListener("click", async () => {
    openLoginBtn.disabled = true;
    const origText = openLoginBtn.textContent;
    openLoginBtn.textContent = "Opening terminal…";
    try {
      const res = await fetch("/api/open-login", {
        method: "POST",
        headers: apiPostHeaders(),
        body: "{}",
      });
      if (res.status === 429) {
        openLoginBtn.textContent = "Wait a few seconds";
        setTimeout(() => {
          openLoginBtn.textContent = origText;
          openLoginBtn.disabled = false;
        }, 2500);
        return;
      }
      if (res.status === 403) {
        setStatus("error", "Session reset — reload page");
        throw new Error("Session expired");
      }
      if (!res.ok) throw new Error("Failed");
      openLoginBtn.textContent = "Complete login in terminal";
      setTimeout(() => {
        openLoginBtn.textContent = origText;
        openLoginBtn.disabled = false;
      }, 4000);
    } catch (_) {
      openLoginBtn.textContent = "Could not open terminal";
      setTimeout(() => {
        openLoginBtn.textContent = origText;
        openLoginBtn.disabled = false;
      }, 2500);
    }
  });

  copyAuthCmdBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText("kite auth login");
      copyAuthCmdBtn.textContent = "Copied!";
      setTimeout(() => (copyAuthCmdBtn.textContent = "Copy command"), 1500);
    } catch (_) {
      copyAuthCmdBtn.textContent = "kite auth login";
    }
  });

  retryAuthBtn.addEventListener("click", () => {
    if (!optionsMeta.expiries.length || !crudeOptionsMeta.expiries.length) loadOptionsMetadata();
    connectStream();
  });

  if (logoutBtn) {
    logoutBtn.addEventListener("click", async () => {
      logoutBtn.disabled = true;
      logoutBtn.textContent = "Logging out…";
      let failed = false;
      try {
        const res = await fetch("/api/logout", {
          method: "POST",
          headers: apiPostHeaders(),
          body: "{}",
        });
        if (!res.ok) {
          failed = true;
          setStatus("error", res.status === 403 ? "Session reset — reload page" : "Logout failed");
        }
      } catch (_) {
        failed = true;
        setStatus("error", "Logout failed");
      } finally {
        if (failed) {
          logoutBtn.textContent = "Logout failed";
          setTimeout(() => {
            logoutBtn.textContent = "Logout";
            logoutBtn.disabled = false;
          }, 2500);
        } else {
          logoutBtn.textContent = "Logout";
          logoutBtn.disabled = false;
        }
      }
    });
  }

  // Boot
  updateTabButtons();
  syncPriceModeControls();
  renderTable();
  loadSavedStateFromFile();
  connectStream();
  loadOptionsMetadata();
})();
