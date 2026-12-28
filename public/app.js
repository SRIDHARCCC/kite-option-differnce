(() => {
  "use strict";

  const STORAGE_KEY_V1 = "kite_nifty_opts_minimal_v1";
  const STORAGE_KEY_TABS = "kite_nifty_opts_tabs_v2";
  const TOP_INDICES = ["NSE:NIFTY 50", "NSE:NIFTY BANK"];
  const clientId = "tab-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);

  let optionsMeta = { expiries: [], byExpiry: {} };
  let tabState = loadTabState();
  let activeTab = tabState.activeTab;
  let rows = tabState.tabs[activeTab];
  let quotes = {};
  let prevPrices = {};
  let eventSource = null;
  let lastSentSubKey = "";
  let saveFileTimer = null;

  const tabsBar = document.getElementById("tabsBar");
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

  function uid() {
    return "r-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
  }

  function makeLeg(expiry = "", strike = "", type = "CE") {
    return { expiry, strike, type };
  }

  function defaultRows() {
    const exp = (optionsMeta && optionsMeta.expiries && optionsMeta.expiries[0]) || "";
    return [
      { id: uid(), a: makeLeg(exp, "", "CE"), b: makeLeg(exp, "", "PE") },
    ];
  }

  function loadTabState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY_TABS));
      if (saved && Array.isArray(saved.tabs) && saved.tabs.length === 3) {
        const idx = Number.isInteger(saved.activeTab) && saved.activeTab >= 0 && saved.activeTab < 3
          ? saved.activeTab
          : 0;
        return { activeTab: idx, tabs: saved.tabs };
      }
    } catch (_) {}

    // Migrate existing rows from v1 into Tab 1
    let tab0 = null;
    try {
      const old = JSON.parse(localStorage.getItem(STORAGE_KEY_V1));
      if (Array.isArray(old) && old.length > 0) tab0 = old;
    } catch (_) {}

    return {
      activeTab: 0,
      tabs: [
        tab0 || [
          { id: uid(), a: makeLeg("", "", "CE"), b: makeLeg("", "", "PE") },
          { id: uid(), a: makeLeg("", "", "CE"), b: makeLeg("", "", "CE") },
        ],
        [{ id: uid(), a: makeLeg("", "", "CE"), b: makeLeg("", "", "PE") }],
        [{ id: uid(), a: makeLeg("", "", "CE"), b: makeLeg("", "", "PE") }],
      ],
    };
  }

  function persistStateToFile() {
    clearTimeout(saveFileTimer);
    saveFileTimer = setTimeout(async () => {
      try {
        await fetch("/api/state", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(tabState),
        });
      } catch (_) {}
    }, 200);
  }

  function saveRows() {
    tabState.activeTab = activeTab;
    tabState.tabs[activeTab] = rows;
    localStorage.setItem(STORAGE_KEY_TABS, JSON.stringify(tabState));
    persistStateToFile();
  }

  async function loadSavedStateFromFile() {
    try {
      const res = await fetch("/api/state", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      if (data.exists && data.state && Array.isArray(data.state.tabs) && data.state.tabs.length === 3) {
        tabState = data.state;
        activeTab =
          Number.isInteger(tabState.activeTab) && tabState.activeTab >= 0 && tabState.activeTab < 3
            ? tabState.activeTab
            : 0;
        rows = tabState.tabs[activeTab];
        localStorage.setItem(STORAGE_KEY_TABS, JSON.stringify(tabState));
        ensureDefaultExpiries();
        updateTabButtons();
        renderTable();
        pushSubscription();
      } else {
        // Seed rows.json on first run with current browser state
        persistStateToFile();
      }
    } catch (_) {}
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

  function resolveSymbol(leg) {
    if (!leg || !leg.expiry || !leg.strike || !leg.type) return null;
    const entry = optionsMeta.byExpiry[leg.expiry];
    if (!entry) return null;
    const strikeNum = Number(leg.strike);
    if (!Number.isFinite(strikeNum)) return null;
    return entry.map[`${strikeNum}|${leg.type}`] || null;
  }

  function getLegPrice(leg) {
    const sym = resolveSymbol(leg);
    if (!sym || !quotes[sym]) return null;
    return quotes[sym].last_price;
  }

  function buildDatalists() {
    datalistsHost.innerHTML = optionsMeta.expiries
      .map((exp) => {
        const strikes = optionsMeta.byExpiry[exp].strikes || [];
        return `<datalist id="strikes-${exp}">${strikes
          .map((s) => `<option value="${s}"></option>`)
          .join("")}</datalist>`;
      })
      .join("");
  }

  function syncBulkControls() {
    if (!bulkRow) return;
    for (const side of ["a", "b"]) {
      const sel = bulkRow.querySelector(`select[data-bulk-side="${side}"][data-bulk-field="expiry"]`);
      if (sel) {
        const expValues = [...new Set(rows.map((r) => r[side].expiry).filter(Boolean))];
        const sharedExp = expValues.length === 1 && rows.every((r) => r[side].expiry === expValues[0]) ? expValues[0] : "";
        const mixedOpt = expValues.length > 1 ? `<option value="" selected disabled>Mixed expiries</option>` : "";
        const expOpts = optionsMeta.expiries.length
          ? optionsMeta.expiries
              .map(
                (exp) =>
                  `<option value="${exp}" ${sharedExp === exp ? "selected" : ""}>${fmtExpiryLabel(exp)}</option>`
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
    const firstExp = optionsMeta.expiries[0] || "";
    if (!firstExp) return;
    let changed = false;
    for (const tabRows of tabState.tabs) {
      for (const r of tabRows) {
        if (!r.a.expiry) { r.a.expiry = firstExp; changed = true; }
        if (!r.b.expiry) { r.b.expiry = firstExp; changed = true; }
      }
    }
    if (changed) saveRows();
  }

  function updateTabButtons() {
    tabsBar.querySelectorAll(".tab-btn").forEach((btn) => {
      const isAct = Number(btn.dataset.tab) === activeTab;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-selected", String(isAct));
    });
  }

  function buildLegHtml(rowId, side, leg) {
    const expiryOptions = optionsMeta.expiries.length
      ? optionsMeta.expiries
          .map(
            (exp) =>
              `<option value="${exp}" ${leg.expiry === exp ? "selected" : ""}>${fmtExpiryLabel(exp)}</option>`
          )
          .join("")
      : `<option value="">Loading…</option>`;

    const listId = leg.expiry ? `strikes-${leg.expiry}` : "";
    return `
      <div class="opt-cell">
        <div class="opt-controls">
          <select class="opt-select" data-row="${rowId}" data-side="${side}" data-field="expiry" aria-label="Expiry">
            ${expiryOptions}
          </select>
          <input
            type="number"
            step="50"
            class="opt-strike"
            data-row="${rowId}"
            data-side="${side}"
            data-field="strike"
            list="${listId}"
            value="${leg.strike}"
            placeholder="Strike"
            aria-label="Strike"
          />
          <div class="type-toggle">
            <button type="button" class="type-btn ce ${leg.type === "CE" ? "active" : ""}" data-row="${rowId}" data-side="${side}" data-type="CE">CE</button>
            <button type="button" class="type-btn pe ${leg.type === "PE" ? "active" : ""}" data-row="${rowId}" data-side="${side}" data-type="PE">PE</button>
          </div>
        </div>
        <div class="opt-price-row">
          <span class="opt-symbol" id="sym-${rowId}-${side}">Enter strike</span>
          <span class="opt-ltp" id="ltp-${rowId}-${side}">--</span>
        </div>
      </div>
    `;
  }

  function renderTable() {
    rowsBody.innerHTML = rows
      .map(
        (r, i) => `
          <tr data-row-id="${r.id}">
            <td class="col-num">${i + 1}</td>
            <td>${buildLegHtml(r.id, "a", r.a)}</td>
            <td>${buildLegHtml(r.id, "b", r.b)}</td>
            <td class="col-diff num" id="diff-${r.id}">
              <span class="diff-val">--</span>
              <span class="diff-pct"></span>
            </td>
            <td class="col-act">
              <button type="button" class="del-btn" data-del="${r.id}" title="Delete row">✕</button>
            </td>
          </tr>
        `
      )
      .join("");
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
  }

  function updateValues() {
    for (const r of rows) {
      for (const side of ["a", "b"]) {
        const leg = r[side];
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
        symEl.textContent = sym.replace(/^NFO:/, "");
        symEl.className = "opt-symbol";
        const q = quotes[sym];
        if (q) {
          ltpEl.textContent = fmt(q.last_price);
          flash(ltpEl, q.last_price, prevPrices[sym]);
        } else {
          ltpEl.textContent = "…";
        }
      }

      const pA = getLegPrice(r.a);
      const pB = getLegPrice(r.b);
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
        diffEl.innerHTML = `<span class="diff-val" style="color:var(--subtle)">--</span><span class="diff-pct"></span>`;
      }
    }
  }

  function getActiveSymbols() {
    const set = new Set(TOP_INDICES);
    for (const tabRows of tabState.tabs) {
      for (const r of tabRows) {
        const sA = resolveSymbol(r.a);
        const sB = resolveSymbol(r.b);
        if (sA) set.add(sA);
        if (sB) set.add(sB);
      }
    }
    return [...set].sort();
  }

  async function pushSubscription() {
    const symbols = getActiveSymbols();
    const key = symbols.join(",");
    if (key === lastSentSubKey) return;
    lastSentSubKey = key;

    try {
      await fetch("/api/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId, symbols }),
      });
    } catch (_) {}
  }

  function connectStream() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }

    const symbols = getActiveSymbols();
    lastSentSubKey = symbols.join(",");
    const url = `/api/stream?clientId=${encodeURIComponent(clientId)}&symbols=${encodeURIComponent(symbols.join(","))}`;
    setStatus("", "Connecting WS…");

    const es = new EventSource(url);
    eventSource = es;

    es.addEventListener("snapshot", (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data && data.quotes) {
          quotes = { ...quotes, ...data.quotes };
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
        quotes[tick.symbol] = tick;

        setAuthExpired(false);
        setStatus("live", "LIVE • WS");
        lastUpdated.textContent = new Date().toLocaleTimeString("en-IN", { hour12: false });

        if (tick.symbol === "NSE:NIFTY 50" || tick.symbol === "NSE:NIFTY BANK") {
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
      const res = await fetch("/api/nifty-options", { cache: "no-store" });
      const data = await res.json();
      if (res.status === 401 || data.auth_expired) {
        setAuthExpired(true);
        setStatus("error", "Auth Required");
        return;
      }
      if (!res.ok) throw new Error(data.error || "Failed to load NIFTY options");
      optionsMeta = data;
      buildDatalists();
      ensureDefaultExpiries();
      renderTable();
      pushSubscription();
    } catch (_) {
      setStatus("error", "Offline");
    }
  }

  // Events
  if (bulkRow) {
    bulkRow.addEventListener("change", (e) => {
      const sel = e.target.closest("select[data-bulk-field='expiry']");
      if (!sel || !sel.value) return;
      const side = sel.dataset.bulkSide;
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
    const exp = optionsMeta.expiries[0] || "";
    rows.push({ id: uid(), a: makeLeg(exp, "", "CE"), b: makeLeg(exp, "", "PE") });
    saveRows();
    renderTable();
  });

  rowsBody.addEventListener("change", (e) => {
    const sel = e.target.closest("select[data-field='expiry']");
    if (sel) {
      const row = rows.find((r) => r.id === sel.dataset.row);
      if (!row) return;
      row[sel.dataset.side].expiry = sel.value;
      saveRows();
      const strikeInput = rowsBody.querySelector(
        `input[data-row="${sel.dataset.row}"][data-side="${sel.dataset.side}"][data-field="strike"]`
      );
      if (strikeInput) strikeInput.setAttribute("list", sel.value ? `strikes-${sel.value}` : "");
      syncBulkControls();
      updateValues();
      pushSubscription();
    }
  });

  rowsBody.addEventListener("input", (e) => {
    const input = e.target.closest("input[data-field='strike']");
    if (!input) return;
    const row = rows.find((r) => r.id === input.dataset.row);
    if (!row) return;
    row[input.dataset.side].strike = input.value.trim();
    saveRows();
    updateValues();
    if (resolveSymbol(row[input.dataset.side])) pushSubscription();
  });

  rowsBody.addEventListener("click", (e) => {
    const typeBtn = e.target.closest(".type-btn");
    if (typeBtn) {
      const row = rows.find((r) => r.id === typeBtn.dataset.row);
      if (!row) return;
      const side = typeBtn.dataset.side;
      row[side].type = typeBtn.dataset.type;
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
      const res = await fetch("/api/open-login", { method: "POST" });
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
    if (!optionsMeta.expiries.length) loadOptionsMetadata();
    connectStream();
  });

  if (logoutBtn) {
    logoutBtn.addEventListener("click", async () => {
      logoutBtn.disabled = true;
      logoutBtn.textContent = "Logging out…";
      try {
        await fetch("/api/logout", { method: "POST" });
      } finally {
        logoutBtn.textContent = "Logout";
        logoutBtn.disabled = false;
      }
    });
  }

  // Boot
  updateTabButtons();
  renderTable();
  loadSavedStateFromFile();
  connectStream();
  loadOptionsMetadata();
})();
