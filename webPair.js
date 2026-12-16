import http from "http";
import { createOrStartSession, getSessionStatus, listSessions } from "./sessionManager.js";
import { config } from "./config.js";

const PORT = Number(process.env.PORT || 3000);

const HTML_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${config.botName} — Pair Number</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; display: flex; min-height: 100vh; align-items: center; justify-content: center; margin: 0; padding: 16px; }
    .card { width: 100%; max-width: 420px; background: #1e293b; border-radius: 14px; padding: 24px; box-shadow: 0 12px 30px rgba(0,0,0,.35); }
    h1 { margin: 0 0 8px; font-size: 22px; }
    p { margin: 0 0 18px; color: #cbd5e1; font-size: 14px; }
    input { width: 100%; box-sizing: border-box; padding: 12px; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #fff; font-size: 16px; margin-bottom: 12px; }
    button { width: 100%; padding: 12px; border: 0; border-radius: 8px; background: #22c55e; color: #052e16; font-weight: 700; font-size: 16px; cursor: pointer; }
    .box { margin-top: 18px; padding: 14px; border-radius: 10px; background: #0f172a; text-align: center; }
    .code { font-size: 28px; letter-spacing: 4px; font-weight: 800; color: #4ade80; margin: 8px 0; }
    .status { font-size: 13px; color: #94a3b8; }
    .err { color: #f87171; font-size: 13px; margin-top: 10px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${config.botName} Pairing</h1>
    <p>Enter WhatsApp number with country code (e.g. <code>947XXXXXXXX</code>) to get a pairing code.</p>
    <input id="phone" type="tel" placeholder="947XXXXXXXX" />
    <button id="btn" onclick="requestPair()">Get Pairing Code</button>
    <div id="err" class="err"></div>
    <div id="result" class="box" style="display:none">
      <div class="status" id="stText">Generating...</div>
      <div class="code" id="codeText">----</div>
      <div class="status">WhatsApp &rarr; Linked devices &rarr; Link with phone number instead</div>
    </div>
  </div>
  <script>
    let pollTimer = null;
    async function requestPair() {
      const phone = document.getElementById("phone").value.trim();
      const errEl = document.getElementById("err");
      const resEl = document.getElementById("result");
      const stEl = document.getElementById("stText");
      const codeEl = document.getElementById("codeText");
      errEl.textContent = "";
      if (!phone) { errEl.textContent = "Please enter a WhatsApp number."; return; }
      document.getElementById("btn").disabled = true;
      stEl.textContent = "Requesting pairing code...";
      codeEl.textContent = "....";
      resEl.style.display = "block";
      try {
        const r = await fetch("/api/pair", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ phone })
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || "Failed");
        codeEl.textContent = data.code || "CONNECTED";
        stEl.textContent = "Status: " + data.status;
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = setInterval(() => pollStatus(data.phone), 3000);
      } catch (e) {
        errEl.textContent = e.message;
      } finally {
        document.getElementById("btn").disabled = false;
      }
    }
    async function pollStatus(phone) {
      try {
        const r = await fetch("/api/status?phone=" + encodeURIComponent(phone));
        const d = await r.json();
        document.getElementById("stText").textContent = "Status: " + d.status;
        if (d.status === "connected") {
          document.getElementById("codeText").textContent = "LINKED ✅";
          clearInterval(pollTimer);
        }
      } catch {}
    }
  </script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://localhost:${PORT}`);

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(HTML_PAGE);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/status") {
    const phone = url.searchParams.get("phone") || "";
    const st = getSessionStatus(phone);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(st));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/sessions") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ sessions: listSessions() }));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/pair") {
    let body = "";
    req.on("data", (chunk) => (body += chunk.toString()));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const out = await createOrStartSession(parsed.phone, { requestCode: true });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`🌐 Web pairing server running on http://localhost:${PORT}`);
});
