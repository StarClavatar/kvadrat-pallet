/**
 * Прямой IPP-клиент для печати в CUPS через Vite/Nginx reverse-proxy (/cups → http://1c-markbad:631).
 * Работает без промежуточного Node print-agent: формирует минимальный бинарный пакет IPP 2.0
 * с форматом `application/vnd.cups-raw` (полный аналог `lp -o raw` для команд TSPL).
 */

export const DEFAULT_CUPS_URL = import.meta.env?.VITE_CUPS_URL || "/cups";
export const DEFAULT_PRINTER = "tsc_te310_office";

const LEGACY_TS4_PRINTER = "TSC_TE310";

export interface PrintJobOptions {
  agentUrl?: string;
  printerName?: string;
  rawDocument: Uint8Array;
}

export interface PrintJobResult {
  success: boolean;
  jobId?: string;
  error?: string;
}

export interface CupsPrinterInfo {
  name: string;
  makeAndModel?: string;
  deviceUri?: string;
  state?: number;
  isLabelPrinter: boolean;
}

interface ParsedIppResponse {
  statusCode: number;
  statusMessage?: string;
  jobId?: number;
  printerState?: number;
  acceptingJobs?: boolean;
}

const LABEL_PRINTER_RE =
  /tsc|zebra|zd\d|zt\d|gk420|gx430|godex|atol|bixolon|xprinter|honeywell|datamax|citiz|urovo|markbad|tspl|zpl|label|thermal/i;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");
let nextRequestId = 1;

export function normalizeCupsUrl(url?: string): string {
  const trimmed = (url || "").trim();
  if (!trimmed || trimmed === "/print-agent") {
    return DEFAULT_CUPS_URL;
  }
  return trimmed.replace(/\/+$/, "");
}

export function normalizePrinterName(name?: string): string {
  const trimmed = (name || "").trim();
  if (!trimmed || trimmed === LEGACY_TS4_PRINTER) {
    return DEFAULT_PRINTER;
  }
  return trimmed;
}

function encodeAttr(tag: number, name: string, value: string): Uint8Array {
  const nameBytes = encoder.encode(name);
  const valueBytes = encoder.encode(value);
  const out = new Uint8Array(1 + 2 + nameBytes.length + 2 + valueBytes.length);

  out[0] = tag;
  out[1] = (nameBytes.length >> 8) & 0xff;
  out[2] = nameBytes.length & 0xff;
  out.set(nameBytes, 3);

  const valOffset = 3 + nameBytes.length;
  out[valOffset] = (valueBytes.length >> 8) & 0xff;
  out[valOffset + 1] = valueBytes.length & 0xff;
  out.set(valueBytes, valOffset + 2);

  return out;
}

function buildIppPacket(
  operationId: number,
  attrs: Uint8Array[],
  payload?: Uint8Array
): ArrayBuffer {
  const reqId = nextRequestId++ & 0x7fffffff || 1;
  const header = new Uint8Array([
    0x02,
    0x00, // IPP 2.0
    (operationId >> 8) & 0xff,
    operationId & 0xff,
    (reqId >> 24) & 0xff,
    (reqId >> 16) & 0xff,
    (reqId >> 8) & 0xff,
    reqId & 0xff,
    0x01, // operation-attributes-tag
  ]);
  const endTag = new Uint8Array([0x03]); // end-of-attributes-tag

  const attrsLength = attrs.reduce((sum, item) => sum + item.length, 0);
  const payloadLength = payload ? payload.byteLength : 0;
  const buffer = new ArrayBuffer(
    header.byteLength + attrsLength + endTag.byteLength + payloadLength
  );
  const total = new Uint8Array(buffer);

  let offset = 0;
  total.set(header, offset);
  offset += header.byteLength;

  for (const attr of attrs) {
    total.set(attr, offset);
    offset += attr.byteLength;
  }

  total.set(endTag, offset);
  offset += endTag.byteLength;

  if (payload) {
    total.set(payload, offset);
  }

  return buffer;
}

function parseIppResponse(buffer: ArrayBuffer): ParsedIppResponse {
  if (buffer.byteLength < 8) {
    return { statusCode: 0xffff, statusMessage: "Некорректный ответ IPP" };
  }

  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const statusCode = view.getUint16(2, false);
  const result: ParsedIppResponse = { statusCode };

  let pos = 8;
  let currentName = "";

  while (pos < bytes.byteLength) {
    const tag = view.getUint8(pos++);

    // end-of-attributes-tag
    if (tag === 0x03) break;

    // delimiter tags (0x01..0x0f) открывают новую группу атрибутов
    if (tag <= 0x0f) {
      currentName = "";
      continue;
    }

    if (pos + 2 > bytes.byteLength) break;
    const nameLen = view.getUint16(pos, false);
    pos += 2;

    if (pos + nameLen + 2 > bytes.byteLength) break;
    if (nameLen > 0) {
      currentName = decoder.decode(bytes.subarray(pos, pos + nameLen));
    }
    pos += nameLen;

    const valLen = view.getUint16(pos, false);
    pos += 2;
    if (pos + valLen > bytes.byteLength) break;

    if ((tag === 0x21 || tag === 0x23) && valLen === 4) {
      const intVal = view.getInt32(pos, false);
      if (currentName === "job-id") result.jobId = intVal;
      if (currentName === "printer-state") result.printerState = intVal;
    } else if (tag === 0x22 && valLen === 1) {
      const boolVal = view.getUint8(pos) !== 0;
      if (currentName === "printer-is-accepting-jobs") {
        result.acceptingJobs = boolVal;
      }
    } else if (tag >= 0x41 && tag <= 0x49) {
      const strVal = decoder.decode(bytes.subarray(pos, pos + valLen));
      if (currentName === "status-message") {
        result.statusMessage = strVal;
      }
    }

    pos += valLen;
  }

  return result;
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, "")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .trim();
}

function sortPrinters(printers: CupsPrinterInfo[]): CupsPrinterInfo[] {
  return printers.sort((a, b) => {
    if (a.isLabelPrinter !== b.isLabelPrinter) {
      return a.isLabelPrinter ? -1 : 1;
    }
    const aShadow = /driverless|implicitclass/i.test(
      `${a.makeAndModel || ""} ${a.deviceUri || ""}`
    );
    const bShadow = /driverless|implicitclass/i.test(
      `${b.makeAndModel || ""} ${b.deviceUri || ""}`
    );
    if (aShadow !== bShadow) {
      return aShadow ? 1 : -1;
    }
    return a.name.localeCompare(b.name, "ru");
  });
}

function decodeIppText(
  tag: number,
  bytes: Uint8Array,
  pos: number,
  valLen: number
): string | null {
  if (tag >= 0x41 && tag <= 0x49) {
    return decoder.decode(bytes.subarray(pos, pos + valLen));
  }
  // 0x35 = textWithLanguage, 0x36 = nameWithLanguage: [2B langLen][lang][2B strLen][str]
  if ((tag === 0x35 || tag === 0x36) && valLen >= 4) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + pos, valLen);
    const langLen = view.getUint16(0, false);
    if (2 + langLen + 2 <= valLen) {
      const strLen = view.getUint16(2 + langLen, false);
      const start = pos + 4 + langLen;
      if (4 + langLen + strLen <= valLen) {
        return decoder.decode(bytes.subarray(start, start + strLen));
      }
    }
  }
  return null;
}

function parsePrintersListResponse(buffer: ArrayBuffer): CupsPrinterInfo[] {
  if (buffer.byteLength < 8) return [];

  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const statusCode = view.getUint16(2, false);
  if (statusCode > 0x00ff) return [];

  const printers: CupsPrinterInfo[] = [];
  let current: (Partial<CupsPrinterInfo> & { info?: string }) | null = null;
  let currentName = "";
  let pos = 8;

  const pushCurrent = () => {
    if (current?.name) {
      const displayModel =
        current.info && current.info !== current.name
          ? current.info
          : current.makeAndModel;
      const signature = `${current.name} ${current.info || ""} ${current.makeAndModel || ""} ${current.deviceUri || ""}`;
      printers.push({
        name: current.name,
        makeAndModel: displayModel,
        deviceUri: current.deviceUri,
        state: current.state,
        isLabelPrinter: LABEL_PRINTER_RE.test(signature),
      });
    }
  };

  while (pos < bytes.byteLength) {
    const tag = view.getUint8(pos++);
    if (tag === 0x03) break;

    // 0x04 = printer-attributes-tag (каждый принтер идёт отдельной группой 0x04)
    if (tag === 0x04) {
      pushCurrent();
      current = {};
      currentName = "";
      continue;
    }

    if (tag <= 0x0f) {
      currentName = "";
      continue;
    }

    if (pos + 2 > bytes.byteLength) break;
    const nameLen = view.getUint16(pos, false);
    pos += 2;

    if (pos + nameLen + 2 > bytes.byteLength) break;
    if (nameLen > 0) {
      currentName = decoder.decode(bytes.subarray(pos, pos + nameLen));
    }
    pos += nameLen;

    const valLen = view.getUint16(pos, false);
    pos += 2;
    if (pos + valLen > bytes.byteLength) break;

    if (current) {
      if ((tag === 0x21 || tag === 0x23) && valLen === 4) {
        if (currentName === "printer-state") {
          current.state = view.getInt32(pos, false);
        }
      } else {
        const strVal = decodeIppText(tag, bytes, pos, valLen);
        if (strVal !== null) {
          if (currentName === "printer-name") current.name = strVal;
          if (currentName === "printer-info") current.info = strVal;
          if (currentName === "printer-make-and-model") current.makeAndModel = strVal;
          if (currentName === "device-uri") current.deviceUri = strVal;
        }
      }
    }

    pos += valLen;
  }

  pushCurrent();
  return sortPrinters(printers);
}

/**
 * Дополняет список принтеров из веб-таблицы CUPS `/printers/`:
 * в CUPS операция 0x4002 по сети скрывает очереди с `printer-is-shared = false`,
 * хотя печать по IPP (`/printers/<name>`) на них полностью разрешена.
 */
function parsePrintersHtmlResponse(html: string): CupsPrinterInfo[] {
  const printers: CupsPrinterInfo[] = [];
  const rowRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowRegex.exec(html)) !== null) {
    const rowHtml = rowMatch[1];
    const linkMatch = /href=["']\/printers\/([^"'/?#]+)["']/i.exec(rowHtml);
    if (!linkMatch) continue;

    let name = linkMatch[1];
    try {
      name = decodeURIComponent(name);
    } catch {
      // keep raw
    }

    const cells: string[] = [];
    const tdRegex = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
    let tdMatch: RegExpExecArray | null;
    while ((tdMatch = tdRegex.exec(rowHtml)) !== null) {
      cells.push(decodeHtmlEntities(tdMatch[1]));
    }

    const description = cells[1] || "";
    const location = cells[2] || "";
    const driver = cells[3] || "";
    const displayModel =
      description && description !== name ? description : driver || undefined;
    const signature = `${name} ${description} ${location} ${driver}`;

    printers.push({
      name,
      makeAndModel: displayModel,
      isLabelPrinter: LABEL_PRINTER_RE.test(signature),
    });
  }

  return printers;
}

/**
 * Запрашивает список всех принтеров в CUPS (объединяет IPP 0x4002 и веб-список `/printers/`,
 * чтобы показывать даже те принтеры, у которых не поставлена галочка Shared).
 */
export async function listPrinters(
  agentUrl: string = DEFAULT_CUPS_URL
): Promise<CupsPrinterInfo[]> {
  const cupsUrl = normalizeCupsUrl(agentUrl);

  const body = buildIppPacket(0x4002, [
    encodeAttr(0x47, "attributes-charset", "utf-8"),
    encodeAttr(0x48, "attributes-natural-language", "en-us"),
    encodeAttr(0x44, "requested-attributes", "printer-name"),
    encodeAttr(0x44, "", "printer-info"),
    encodeAttr(0x44, "", "printer-make-and-model"),
    encodeAttr(0x44, "", "printer-state"),
    encodeAttr(0x44, "", "device-uri"),
  ]);

  const [ippResult, htmlResult] = await Promise.allSettled([
    fetch(`${cupsUrl}/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/ipp",
      },
      body,
    }).then(async (res) =>
      res.ok ? parsePrintersListResponse(await res.arrayBuffer()) : []
    ),
    fetch(`${cupsUrl}/printers/`, {
      method: "GET",
    }).then(async (res) =>
      res.ok ? parsePrintersHtmlResponse(await res.text()) : []
    ),
  ]);

  const merged = new Map<string, CupsPrinterInfo>();

  if (htmlResult.status === "fulfilled") {
    for (const p of htmlResult.value) {
      merged.set(p.name, p);
    }
  }

  if (ippResult.status === "fulfilled") {
    for (const p of ippResult.value) {
      const existing = merged.get(p.name);
      merged.set(p.name, {
        ...existing,
        ...p,
        makeAndModel: p.makeAndModel || existing?.makeAndModel,
        isLabelPrinter: Boolean(p.isLabelPrinter || existing?.isLabelPrinter),
      });
    }
  }

  return sortPrinters(Array.from(merged.values()));
}

export async function sendPrintJob(
  options: PrintJobOptions
): Promise<PrintJobResult> {
  const cupsUrl = normalizeCupsUrl(options.agentUrl);
  const printerName = (options.printerName || DEFAULT_PRINTER).trim();
  const encodedPrinter = encodeURIComponent(printerName);
  const printerUri = `ipp://localhost/printers/${encodedPrinter}`;

  // 0x0002 = Print-Job; application/vnd.cups-raw отправляет TSPL напрямую без PDF/растеризации
  const body = buildIppPacket(
    0x0002,
    [
      encodeAttr(0x47, "attributes-charset", "utf-8"),
      encodeAttr(0x48, "attributes-natural-language", "en-us"),
      encodeAttr(0x45, "printer-uri", printerUri),
      encodeAttr(0x42, "requesting-user-name", "kvadrat-pwa"),
      encodeAttr(0x42, "job-name", "datamatrix-tspl"),
      encodeAttr(0x49, "document-format", "application/vnd.cups-raw"),
    ],
    options.rawDocument
  );

  try {
    const res = await fetch(`${cupsUrl}/printers/${encodedPrinter}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/ipp",
      },
      body,
    });

    if (!res.ok) {
      return { success: false, error: `CUPS HTTP ${res.status}` };
    }

    const parsed = parseIppResponse(await res.arrayBuffer());

    if (parsed.statusCode <= 0x00ff) {
      return {
        success: true,
        jobId: parsed.jobId ? `#${parsed.jobId}` : undefined,
      };
    }

    if (parsed.statusCode === 0x0406) {
      return {
        success: false,
        error: `Принтер «${printerName}» не найден в CUPS`,
      };
    }

    return {
      success: false,
      error:
        parsed.statusMessage ||
        `Ошибка CUPS IPP 0x${parsed.statusCode.toString(16).padStart(4, "0")}`,
    };
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : "Нет связи с сервером печати CUPS";
    return { success: false, error: message };
  }
}

export async function checkPrinter(
  agentUrl: string = DEFAULT_CUPS_URL,
  printerName: string = DEFAULT_PRINTER
): Promise<{ online: boolean; message: string }> {
  const cupsUrl = normalizeCupsUrl(agentUrl);
  const cleanPrinter = (printerName || DEFAULT_PRINTER).trim();
  const encodedPrinter = encodeURIComponent(cleanPrinter);
  const printerUri = `ipp://localhost/printers/${encodedPrinter}`;

  // 0x000b = Get-Printer-Attributes
  const body = buildIppPacket(0x000b, [
    encodeAttr(0x47, "attributes-charset", "utf-8"),
    encodeAttr(0x48, "attributes-natural-language", "en-us"),
    encodeAttr(0x45, "printer-uri", printerUri),
    encodeAttr(0x44, "requested-attributes", "printer-state"),
    encodeAttr(0x44, "", "printer-is-accepting-jobs"),
  ]);

  try {
    const res = await fetch(`${cupsUrl}/printers/${encodedPrinter}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/ipp",
      },
      body,
    });

    if (!res.ok) {
      return { online: false, message: `CUPS HTTP ${res.status}` };
    }

    const parsed = parseIppResponse(await res.arrayBuffer());

    if (parsed.statusCode === 0x0406) {
      return {
        online: false,
        message: `Принтер «${cleanPrinter}» не найден в CUPS`,
      };
    }

    if (parsed.statusCode > 0x00ff) {
      return {
        online: false,
        message:
          parsed.statusMessage ||
          `Ошибка CUPS IPP 0x${parsed.statusCode.toString(16).padStart(4, "0")}`,
      };
    }

    // printer-state: 3 = idle, 4 = processing, 5 = stopped
    if (parsed.printerState === 5) {
      return {
        online: false,
        message: `Принтер «${cleanPrinter}» приостановлен в CUPS`,
      };
    }

    if (parsed.acceptingJobs === false) {
      return {
        online: false,
        message: `Принтер «${cleanPrinter}» не принимает задания`,
      };
    }

    return { online: true, message: "Принтер готов к печати" };
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : "Нет связи с сервером печати CUPS";
    return { online: false, message };
  }
}
