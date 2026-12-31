# NIFTY Options Diff Desk

A minimal, zero-dependency local web dashboard for comparing live **NFO NIFTY** and **MCX CRUDEOIL** option premiums (`A − B`) using your installed **Zerodha `kite` CLI** over a shared **WebSocket** stream (`kite stream ticks`).

## Features
- **Live top bar:** `NIFTY 50`, `BANKNIFTY`, and the nearest active **`CRUDEOIL` future** streaming in real time
- **4 independent tabs:** Tabs 1–3 for **NFO NIFTY options** and **Tab 4 • CRUDEOIL** for **MCX `CRUDEOIL` options** — each with **Add Row** and **Delete** (saved locally to `rows.json` inside this folder)
- **Expiry, Strike & CE/PE picker:** Autocomplete from active contracts with per-leg or column **`LTP` / `Bid` / `Ask`** price source toggles
- **Column bulk controls (`ALL`):** Change **Expiry**, switch **`CE` / `PE`**, or shift existing strikes by **`−100` / `+100`** across the entire Option A or Option B column at once (persisted automatically to `rows.json` and `localStorage`)
- **Live `A − B` difference:** Shows absolute difference and percentage vs. `B`
- **Shared WebSocket:** Single `kite stream ticks --json` connection pushed to the browser over SSE (no HTTP quote polling rate limits)
- **Built-in auth controls:**
  - Automatically detects `kite auth logout` / expired sessions and closes the WebSocket
  - **Open Login Terminal** button launches `kite auth login` in a separate PowerShell window (credentials never touch the browser or server)
  - **Logout** button runs `kite auth logout`

---

## Moving This Folder to Another Computer

There are **no npm packages** to install (`node_modules` is not needed). After copying this entire folder to another Windows PC, do the following:

### 1. Install Prerequisites
1. **Node.js** (v22 LTS or newer) — <https://nodejs.org/>
   - Verify in PowerShell:
     ```powershell
     node --version
     ```
2. **Zerodha `kite` CLI** (`kite.exe` installed and available in your `PATH`)
   - Verify in PowerShell:
     ```powershell
     kite --version
     ```

### 2. Sign in to Kite (once per day)
Run in PowerShell:
```powershell
kite auth login
```
Enter your Zerodha **User ID**, **Password**, and **2FA / TOTP** code.

*(You can also skip this step and click **Open Login Terminal** inside the dashboard banner after starting the app.)*

### 3. Start the Dashboard
- **Double-click** `start-dashboard.bat`  
  *(or in PowerShell inside this folder)*:
  ```powershell
  .\start-dashboard.ps1
  ```
- Or start the server manually:
  ```powershell
  node server.js
  ```
- Open **http://localhost:3000** in your browser.

---

## Stopping & Logging Out
- **Logout from Kite:** Click **Logout** in the top-right corner of the dashboard (runs `kite auth logout` and closes the WebSocket immediately).
- **Stop the server:** Close the terminal window running `node server.js` (or press `Ctrl + C`).

---

## Security Notes
- This server binds strictly to `127.0.0.1` (loopback only) and has **no user login** — it is intended for single-user local machines only. Do **not** expose it over a LAN, reverse proxy, or public tunnel without adding authentication.
- Never copy `%APPDATA%\kite\config.json` (your Kite access token) into this folder.

## Optional Environment Variables
You only need these if your setup uses non-default locations or ports:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Change the local web server port |
| `KITE_BIN` | `kite` | Full path to `kite.exe` if it is not in `PATH` |
| `KITE_CONFIG` | `%APPDATA%\kite\config.json` | Custom path to Kite CLI config file |

Example in PowerShell:
```powershell
$env:PORT = "3005"
node server.js
```

---

## Files in This Folder
```text
.
├── server.js            # Zero-dependency Node.js backend + shared Kite WebSocket bridge
├── rows.json            # Auto-created file storing your saved Tab 1–4 rows
├── start-dashboard.bat  # One-click Windows launcher
├── start-dashboard.ps1  # PowerShell launcher
├── README.md            # Setup guide
└── public/
    ├── index.html       # Dashboard layout
    ├── styles.css       # Kite-inspired minimal styling
    └── app.js           # Tabs, expiry/strike/CE-PE picker, SSE ticks, A − B diff
```

---

## Troubleshooting
- **"`kite` is not recognized":** Make sure `kite.exe` is in your system `PATH`, or set `$env:KITE_BIN` to the full path of `kite.exe`.
- **Dashboard shows `Auth Required`:** Click **Open Login Terminal** (or run `kite auth login`). Live WebSocket ticks resume automatically within ~1 second.
- **Port `3000` already in use:** Set `$env:PORT = "3005"` before running `node server.js`, then open `http://localhost:3005`.
- **Saved rows:** Your rows across Tab 1–4 are saved in **`rows.json`** inside this folder, so they survive closing the server, switching browsers, changing ports, and copying the folder to another PC.
