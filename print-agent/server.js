/**
 * Print-agent: PWA шлёт сырой TSPL → node-cups (lp) печатает на локальный CUPS.
 * Должен крутиться на машине, где есть принтер в `lpstat -p` (обычно ts4).
 *
 *   GET  /health?printer=TSC_TE310
 *   POST /print   body = raw TSPL, headers: X-Printer-Name
 */
const http = require("http");
const { printBuffer, getPrinterNames } = require("node-cups");

const PORT = Number(process.env.PORT) || 3131;
const DEFAULT_PRINTER = process.env.PRINTER || "TSC_TE310";

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, X-Printer-Name"
  );
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  setCors(res);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || "/", `http://${req.headers.host}`);

  try {
    if (req.method === "GET" && url.pathname === "/health") {
      const printer = url.searchParams.get("printer") || DEFAULT_PRINTER;
      const printers = await getPrinterNames();
      const online = printers.includes(printer);
      sendJson(res, online ? 200 : 503, { online, printer, printers });
      return;
    }

    if (req.method === "POST" && url.pathname === "/print") {
      const printer = String(req.headers["x-printer-name"] || DEFAULT_PRINTER);
      const data = await readBody(req);

      if (!data.length) {
        sendJson(res, 400, { ok: false, error: "Пустое тело: нужен raw TSPL" });
        return;
      }

      // raw=true — не гонять TSPL через драйвер как PDF
      const result = await printBuffer(data, {
        printer,
        printerOptions: { raw: "true" },
      });

      sendJson(res, 200, {
        ok: true,
        requestId: result.requestId || null,
        stdout: result.stdout,
      });
      return;
    }

    sendJson(res, 404, { error: "Используй GET /health или POST /print" });
  } catch (err) {
    console.error("print-agent error:", err);
    sendJson(res, 500, {
      ok: false,
      error: err?.message || String(err),
    });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(
    `Print agent http://0.0.0.0:${PORT} → node-cups/lp (default ${DEFAULT_PRINTER})`
  );
});
