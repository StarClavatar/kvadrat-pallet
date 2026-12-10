import { writeBarcode } from "zxing-wasm";

/**
 * Извлекает GTIN из сырого кода маркировки Честного ЗНАКа.
 * В КМ вида `010467010522068721...`:
 * - после `01` идут 14 цифр GTIN-14 (`04670105220687`);
 * - если в начале стоит ведущий `0` (после `010`), возвращается 13-значный EAN-13 (`4670105220687`).
 */
export function extractGtinFromMarkingCode(raw: string): string | null {
  let s = raw.replace(/<GS>/gi, "\x1d").trim();
  while (s.length && (s.charCodeAt(0) === 0xe8 || s.charCodeAt(0) === 0x1d)) {
    s = s.slice(1);
  }
  if (!s.startsWith("01") || s.length < 16) return null;
  const gtin14 = s.slice(2, 16);
  if (!/^\d{14}$/.test(gtin14)) return null;
  return gtin14.startsWith("0") ? gtin14.slice(1) : gtin14;
}

/**
 * Проверка контрольной цифры стандартного штрихкода EAN-13.
 */
export function isValidEan13(code: string): boolean {
  if (!/^\d{13}$/.test(code)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const digit = code.charCodeAt(i) - 48;
    sum += i % 2 === 0 ? digit : digit * 3;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === code.charCodeAt(12) - 48;
}

/**
 * Код маркировки Честного знака для DataMatrix ]d2.
 *
 * Регламент ЦРПТ:
 *   FNC1 + 01 и GTIN (ровно 14 цифр) + 21 и серия переменной длины
 *   + GS + код проверки.
 * Код проверки: 93 и 4 символа, либо 91 и 4 символа,
 * либо 91 (4) + GS + 92 (44 или 88 символов).
 * Скобки входят в алфавит серии. Единственный разделитель полей — GS, символ 29.
 * В текстовой копии GS пропадает, хвост тогда отделяется по этой фиксированной длине.
 * Экранирование скобок нужно только строке для ZXing: в матрице остаётся сам символ.
 */
export function toGs1Parenthetical(raw: string): string {
  let s = raw.replace(/<GS>/gi, "\x1d").trim();

  while (s.length && (s.charCodeAt(0) === 0xe8 || s.charCodeAt(0) === 0x1d)) {
    s = s.slice(1);
  }

  if (!s.startsWith("01") || s.length < 18) {
    throw new Error("КМ должен начинаться с AI 01 + GTIN (14 цифр)");
  }

  const gtin = s.slice(2, 16);
  if (!/^\d{14}$/.test(gtin)) {
    throw new Error("КМ должен начинаться с AI 01 + GTIN (14 цифр)");
  }
  if (s.slice(16, 18) !== "21") {
    throw new Error("После GTIN ожидается AI 21 (серийный номер)");
  }

  const { serial, tail } = splitSerialAndCrypto(s.slice(18));
  if (!serial) {
    throw new Error("Пустой серийный номер (AI 21)");
  }

  const parts = [`(01)${gtin}`, `(21)${escapeGs1Value(serial)}`];
  let rest = tail;
  while (rest.length) {
    if (rest.charCodeAt(0) === 0x1d) {
      rest = rest.slice(1);
      continue;
    }
    const ai = rest.slice(0, 2);
    if (!/^(91|92|93)$/.test(ai)) break;
    const valueLength = ai === "92" ? (rest.length - 2 >= 88 ? 88 : 44) : 4;
    parts.push(`(${ai})${escapeGs1Value(rest.slice(2, 2 + valueLength))}`);
    rest = rest.slice(2 + valueLength);
  }

  return parts.join("");
}

function splitSerialAndCrypto(rest: string): { serial: string; tail: string } {
  const gsAt = rest.indexOf("\x1d");
  if (gsAt !== -1) {
    return { serial: rest.slice(0, gsAt), tail: rest.slice(gsAt + 1) };
  }

  const tailLength = cryptoTailLength(rest);
  if (tailLength > 0 && rest.length > tailLength) {
    return { serial: rest.slice(0, -tailLength), tail: rest.slice(-tailLength) };
  }
  return { serial: rest, tail: "" };
}

function cryptoTailLength(rest: string): number {
  if (/91.{4}92.{88}$/.test(rest)) return 96;
  if (/91.{4}92.{44}$/.test(rest)) return 52;
  if (/92.{88}$/.test(rest)) return 90;
  if (/92.{44}$/.test(rest)) return 46;
  if (/(91|93).{4}$/.test(rest)) return 6;
  return 0;
}

function escapeGs1Value(value: string): string {
  return value.replace(/[()\\]/g, (ch) => `\\${ch}`);
}

export interface TsplLabelOptions {
  /** Ширина этикетки в мм (по умолчанию 58) */
  widthMm?: number;
  /** Высота этикетки в мм (по умолчанию 40) */
  heightMm?: number;
  /** Разрешение принтера в DPI (по умолчанию 300) */
  dpi?: number;
  /** Расстояние между этикетками на ленте (GAP) в мм (по умолчанию 2) */
  gapMm?: number;
  /** Высота области печати (по умолчанию 20 мм); ширина считается автоматически */
  printHeightMm?: number;
  /** Расстояние между DataMatrix и линейным штрихкодом в мм (по умолчанию 3) */
  betweenCodesMm?: number;
  /** Количество копий (по умолчанию 1) */
  copies?: number;
  /** Минимальный отступ от краёв этикетки в мм (по умолчанию 1.5) */
  marginMm?: number;
}

export interface GeneratedTsplResult {
  /** Бинарный буфер готовых TSPL команд для отправки в принтер */
  data: Uint8Array;
  /** Сгенерированный векторный SVG всей этикетки для предпросмотра на экране */
  svg: string;
  /** Размер матрицы модулей DataMatrix (например, 24x24) */
  matrixSize: { width: number; height: number };
  /** Фактическая высота/сторона DataMatrix на этикетке в мм */
  codeSizeMm: number;
  /** Автоматически рассчитанная общая ширина печати (оба кода + зазор между ними) в мм */
  totalPrintWidthMm: number;
  /** Извлечённый GTIN / EAN-13 (например, 4670105220687) */
  gtin: string | null;
  /** Был ли размещён линейный штрихкод справа */
  gtinPrinted: boolean;
  /** Предупреждение по макету, если этикетка слишком узкая или высота упёрлась в ширину ленты */
  layoutWarning?: string;
}

function extractPathD(svg: string): string {
  const m = svg.match(/<path[^>]*\bd="([^"]+)"/i);
  return m ? m[1] : "";
}

/**
 * Максимальная высота печати (мм), при которой и квадратный DataMatrix,
 * и пропорциональный штрихкод EAN-13 помещаются рядом по ширине и высоте этикетки без сжатия.
 */
export function computeMaxProportionalHeightMm(params: {
  labelWidthMm: number;
  labelHeightMm: number;
  betweenCodesMm: number;
  dpi?: number;
  marginMm?: number;
}): number {
  const {
    labelWidthMm,
    labelHeightMm,
    betweenCodesMm,
    dpi = 300,
    marginMm = 1.5,
  } = params;

  const dotsPerMm = dpi / 25.4;
  const availW = Math.max(16, Math.round((labelWidthMm - marginMm * 2) * dotsPerMm));
  const availH = Math.max(16, Math.round((labelHeightMm - marginMm * 2) * dotsPerMm));
  const gapDots = Math.max(0, Math.round(betweenCodesMm * dotsPerMm));
  const eanModules = 104;
  const minNarrow = labelWidthMm >= 38 && dpi >= 280 ? 2 : 1;

  // Чтобы EAN-13 никогда не сжимался уже квадрата DataMatrix: W_ean >= 0.9 * W_dm
  let bestDmDots = 0;
  for (let narrow = 8; narrow >= minNarrow; narrow--) {
    const eanW = eanModules * narrow;
    const maxDmByWidth = availW - gapDots - eanW;
    const maxDmByProportion = Math.floor(eanW / 0.9);
    const candidateDm = Math.min(availH, maxDmByWidth, maxDmByProportion);
    if (candidateDm >= Math.round(9 * dotsPerMm) && candidateDm > bestDmDots) {
      bestDmDots = candidateDm;
    }
  }

  if (bestDmDots === 0) {
    // Если лента узкая и помещается только один DataMatrix
    return Math.max(8, Math.floor(Math.min(availW, availH) / dotsPerMm));
  }

  return Math.max(8, Math.floor(bestDmDots / dotsPerMm));
}

/**
 * Рассчитывает автоматическую ширину печати (в мм) по заданным размерам этикетки,
 * высоте печати и расстоянию между кодами — без горизонтального сжатия штрихкода.
 */
export function estimateAutoPrintWidthMm(params: {
  labelWidthMm: number;
  labelHeightMm: number;
  printHeightMm: number;
  betweenCodesMm: number;
  dpi?: number;
  marginMm?: number;
}): number {
  const {
    labelWidthMm,
    labelHeightMm,
    printHeightMm,
    betweenCodesMm,
    dpi = 300,
    marginMm = 1.5,
  } = params;

  const dotsPerMm = dpi / 25.4;
  const availW = Math.max(16, Math.round((labelWidthMm - marginMm * 2) * dotsPerMm));
  const availH = Math.max(16, Math.round((labelHeightMm - marginMm * 2) * dotsPerMm));
  const gapDots = Math.max(0, Math.round(betweenCodesMm * dotsPerMm));
  const eanModules = 104;
  const minNarrow = labelWidthMm >= 38 && dpi >= 280 ? 2 : 1;

  const maxPropH = computeMaxProportionalHeightMm(params);
  const effectiveHeightMm = Math.min(printHeightMm, maxPropH);
  const dmDots = Math.min(
    availH,
    availW,
    Math.max(24, Math.round(effectiveHeightMm * dotsPerMm))
  );

  const maxFitNarrow = Math.min(
    8,
    Math.floor((availW - dmDots - gapDots) / eanModules)
  );
  if (maxFitNarrow < minNarrow || eanModules * maxFitNarrow < Math.floor(dmDots * 0.85)) {
    return Number((dmDots / dotsPerMm).toFixed(1));
  }

  const idealNarrow = Math.min(
    8,
    Math.max(minNarrow, Math.round((dmDots * 1.32) / eanModules))
  );
  const narrow = Math.min(maxFitNarrow, idealNarrow);
  const totalDots = dmDots + gapDots + eanModules * narrow;
  return Number((totalDots / dotsPerMm).toFixed(1));
}

/**
 * Генерирует TSPL-буфер и точное пропорциональное SVG-превью без вложенных <svg> и без искажения шрифта:
 * - слева квадрат GS1 DataMatrix;
 * - через `betweenCodesMm` справа — штрихкод EAN-13 с цифрами под полосками без приплюснутости/сжатия.
 */
export async function generateDatamatrixTspl(
  rawCode: string,
  options: TsplLabelOptions = {}
): Promise<GeneratedTsplResult> {
  const {
    widthMm = 58,
    heightMm = 40,
    dpi = 300,
    gapMm = 2,
    printHeightMm = 20,
    betweenCodesMm = 3,
    copies = 1,
    marginMm = 1.5,
  } = options;

  const gs1Input = toGs1Parenthetical(rawCode);
  const gtin = extractGtinFromMarkingCode(rawCode);

  const zxingResult = await writeBarcode(gs1Input, {
    format: "DataMatrix",
    forceSquareDataMatrix: true,
    options: "gs1",
  });

  if (zxingResult.error) {
    throw new Error(`Ошибка ZXing GS1 DataMatrix: ${zxingResult.error}`);
  }

  const { symbol } = zxingResult;
  if (!symbol || !symbol.width || !symbol.height || !symbol.data) {
    throw new Error("ZXing не вернул данные матрицы DataMatrix");
  }

  const dotsPerMm = dpi / 25.4;
  const labelWidthDots = Math.max(40, Math.round(widthMm * dotsPerMm));
  const labelHeightDots = Math.max(40, Math.round(heightMm * dotsPerMm));
  const marginDots = Math.round(marginMm * dotsPerMm);

  const availWidthDots = Math.max(16, labelWidthDots - marginDots * 2);
  const availHeightDots = Math.max(16, labelHeightDots - marginDots * 2);
  const requestedHeightDots = Math.min(
    availHeightDots,
    Math.max(symbol.width, Math.round(printHeightMm * dotsPerMm))
  );

  const useEan13 = Boolean(gtin && isValidEan13(gtin));
  // EAN-13: 9 модулей вынос первой цифры влево + 95 модулей полосок = 104 модуля
  const leftDigitModules = useEan13 ? 9 : 0;
  const barModules = useEan13 ? 95 : 123;
  const totalLinearModules = leftDigitModules + barModules;
  const gapBetweenDots = Math.max(0, Math.round(betweenCodesMm * dotsPerMm));
  const minNarrow = widthMm >= 38 && dpi >= 280 ? 2 : 1;

  let scale = 1;
  let narrowDots = 2;
  let gtinPrinted = false;
  let layoutWarning: string | undefined;

  const maxScaleSingle = Math.max(
    1,
    Math.floor(Math.min(availWidthDots, availHeightDots) / symbol.width)
  );
  const desiredScale = Math.max(
    1,
    Math.min(maxScaleSingle, Math.round(requestedHeightDots / symbol.width))
  );

  if (gtin) {
    // Ищем лучшую пару (dmScale, narrow), где:
    // 1) оба кода помещаются в ширину и высоту этикетки;
    // 2) штрихкод EAN-13 НЕ сжимается уже квадрата DataMatrix (eanWidth >= 0.88 * dmWidth);
    // 3) размер максимально близок к запрошенной printHeightMm (но не больше неё).
    let bestPair: { s: number; n: number } | null = null;
    let maxPossiblePair: { s: number; n: number } | null = null;

    const minDualScale = Math.max(
      1,
      Math.floor(Math.round(9 * dotsPerMm) / symbol.width)
    );

    for (let s = maxScaleSingle; s >= minDualScale; s--) {
      const dmW = symbol.width * s;
      const room = availWidthDots - dmW - gapBetweenDots;
      const maxFitN = Math.min(8, Math.floor(room / totalLinearModules));
      if (maxFitN < minNarrow) continue;

      const idealN = Math.min(
        8,
        Math.max(minNarrow, Math.round((dmW * 1.32) / totalLinearModules))
      );
      const chosenN = Math.min(maxFitN, idealN);
      const eanW = totalLinearModules * chosenN;

      // Защита от горизонтального сплющивания штрихкода
      if (eanW < Math.floor(dmW * 0.88)) continue;

      if (!maxPossiblePair) {
        maxPossiblePair = { s, n: chosenN };
      }
      if (s <= desiredScale) {
        bestPair = { s, n: chosenN };
        break;
      }
    }

    if (bestPair) {
      scale = bestPair.s;
      narrowDots = bestPair.n;
      gtinPrinted = true;
    } else if (maxPossiblePair) {
      // Пользователь выставил высоту больше, чем физически влезает по ширине двух кодов —
      // фиксируем на максимальном пропорциональном размере без сплющивания штрихкода
      scale = maxPossiblePair.s;
      narrowDots = maxPossiblePair.n;
      gtinPrinted = true;
      const cappedMm = Math.round((symbol.width * scale) / dotsPerMm);
      if (printHeightMm > cappedMm + 1) {
        layoutWarning = `Для ширины ${widthMm} мм максимальная высота двух кодов без сжатия — ${cappedMm} мм`;
      }
    } else {
      // На эту ширину второй код физически не влезает вообще — печатаем только DataMatrix
      scale = desiredScale;
      gtinPrinted = false;
      layoutWarning = `На ленту ${widthMm}×${heightMm} мм второй штрихкод не помещается — уменьшите отступ или увеличьте ширину этикетки`;
    }
  } else {
    scale = desiredScale;
  }

  const codeWidthDots = symbol.width * scale;
  const codeHeightDots = symbol.height * scale;
  const widthBytes = Math.ceil(codeWidthDots / 8);

  let dmPosX: number;
  const dmPosY = Math.max(0, Math.floor((labelHeightDots - codeHeightDots) / 2));

  let barcodeCommand = "";
  let linearVisualLeftDots = 0;
  let linearVisualWidthDots = 0;
  let barStartX = 0;
  let barHeightDots = 0;
  let linearTotalHeightDots = 0;
  let linearPosY = 0;
  let totalGroupWidthDots = codeWidthDots;

  if (gtinPrinted && gtin) {
    linearVisualWidthDots = totalLinearModules * narrowDots;
    totalGroupWidthDots = codeWidthDots + gapBetweenDots + linearVisualWidthDots;
    const groupStartX = Math.floor((labelWidthDots - totalGroupWidthDots) / 2);

    dmPosX = Math.max(0, groupStartX);
    linearVisualLeftDots = dmPosX + codeWidthDots + gapBetweenDots;
    barStartX = linearVisualLeftDots + leftDigitModules * narrowDots;

    // Высота цифр под полосками в TSPL ~ 2.4 мм.
    // Ограничиваем высоту EAN-13 пропорционально его ширине (не выше 0.85 от ширины),
    // чтобы штрихкод никогда не вытягивался в узкий вертикальный забор.
    const textHeightDots = Math.round(2.4 * dotsPerMm);
    const maxProportionalLinearHeight = Math.round(linearVisualWidthDots * 0.85);
    const targetLinearHeight = Math.min(
      availHeightDots,
      codeHeightDots,
      maxProportionalLinearHeight
    );
    barHeightDots = Math.max(
      Math.round(6.5 * dotsPerMm),
      targetLinearHeight - textHeightDots
    );
    linearTotalHeightDots = barHeightDots + textHeightDots;
    linearPosY = Math.max(
      0,
      Math.floor((labelHeightDots - linearTotalHeightDots) / 2)
    );

    if (useEan13) {
      barcodeCommand = `BARCODE ${barStartX},${linearPosY},"EAN13",${barHeightDots},2,0,${narrowDots},${narrowDots},"${gtin.slice(
        0,
        12
      )}"\r\n`;
    } else {
      barcodeCommand = `BARCODE ${barStartX},${linearPosY},"128",${barHeightDots},2,0,${narrowDots},${narrowDots},"${gtin}"\r\n`;
    }
  } else {
    const paddedWidthDots = widthBytes * 8;
    dmPosX = Math.max(0, Math.floor((labelWidthDots - paddedWidthDots) / 2));
  }

  const bitmapLength = widthBytes * codeHeightDots;
  const bitmapBuffer = new Uint8Array(bitmapLength).fill(0xff);

  for (let row = 0; row < symbol.height; row++) {
    for (let col = 0; col < symbol.width; col++) {
      const isBlack = symbol.data[row * symbol.width + col] === 0;
      if (!isBlack) continue;

      for (let dy = 0; dy < scale; dy++) {
        const py = row * scale + dy;
        const rowOffset = py * widthBytes;
        for (let dx = 0; dx < scale; dx++) {
          const px = col * scale + dx;
          const byteIdx = rowOffset + Math.floor(px / 8);
          const bitIdx = 7 - (px % 8);
          bitmapBuffer[byteIdx] &= ~(1 << bitIdx);
        }
      }
    }
  }

  const headerText =
    `SIZE ${widthMm} mm, ${heightMm} mm\r\n` +
    `GAP ${gapMm} mm, 0 mm\r\n` +
    `DIRECTION 0\r\n` +
    `CLS\r\n` +
    `BITMAP ${dmPosX},${dmPosY},${widthBytes},${codeHeightDots},0,`;

  const footerText = `\r\n${barcodeCommand}PRINT ${copies},1\r\n`;

  const encoder = new TextEncoder();
  const headerBytes = encoder.encode(headerText);
  const footerBytes = encoder.encode(footerText);

  const fullPayload = new Uint8Array(
    headerBytes.length + bitmapBuffer.length + footerBytes.length
  );
  fullPayload.set(headerBytes, 0);
  fullPayload.set(bitmapBuffer, headerBytes.length);
  fullPayload.set(footerBytes, headerBytes.length + bitmapBuffer.length);

  // Точное векторное SVG-превью в миллиметрах БЕЗ вложенных <svg> и БЕЗ preserveAspectRatio="none" на тексте
  const dmPathD = extractPathD(zxingResult.svg);
  const dmXmm = dmPosX / dotsPerMm;
  const dmYmm = dmPosY / dotsPerMm;
  const dmModMm = scale / dotsPerMm;

  const dmGroupSvg = `<g transform="translate(${dmXmm.toFixed(3)},${dmYmm.toFixed(
    3
  )}) scale(${dmModMm.toFixed(4)})" fill="#000000"><path d="${dmPathD}"/></g>`;

  let linearGroupSvg = "";
  if (gtinPrinted && gtin) {
    const linearBarcode = await writeBarcode(gtin, {
      format: useEan13 ? "EAN-13" : "Code128",
      withHRT: false,
    });
    const barPathD = !linearBarcode.error ? extractPathD(linearBarcode.svg) : "";

    if (barPathD) {
      const modMm = narrowDots / dotsPerMm;
      const barStartMm = barStartX / dotsPerMm;
      const linTopMm = linearPosY / dotsPerMm;
      const barHmm = barHeightDots / dotsPerMm;

      if (useEan13) {
        // В Zint EAN-13 штрихи начинаются с x=11, высота опорных штрихов = 55, обычных = 50
        const guardHmm = Math.min(
          (linearTotalHeightDots / dotsPerMm),
          barHmm * 1.09
        );
        const pathScaleY = guardHmm / 55;
        const pathTranslateX = barStartMm - 11 * modMm;
        const fontSizeMm = Math.min(2.6, Math.max(1.35, modMm * 9.4));
        const textBaselineY = linTopMm + barHmm + fontSizeMm * 0.88;

        const firstDigit = gtin[0];
        const leftSix = gtin.slice(1, 7);
        const rightSix = gtin.slice(7, 13);

        const xFirst = barStartMm - 4.5 * modMm;
        const xLeftSix = barStartMm + 24 * modMm;
        const xRightSix = barStartMm + 71 * modMm;

        linearGroupSvg =
          `<g fill="#000000">` +
          `<g transform="translate(${pathTranslateX.toFixed(3)},${linTopMm.toFixed(
            3
          )}) scale(${modMm.toFixed(4)},${pathScaleY.toFixed(4)})"><path d="${barPathD}"/></g>` +
          `<text x="${xFirst.toFixed(2)}" y="${textBaselineY.toFixed(
            2
          )}" text-anchor="middle" font-family="ui-monospace, monospace" font-weight="700" font-size="${fontSizeMm.toFixed(
            2
          )}">${firstDigit}</text>` +
          `<text x="${xLeftSix.toFixed(2)}" y="${textBaselineY.toFixed(
            2
          )}" text-anchor="middle" font-family="ui-monospace, monospace" font-weight="700" font-size="${fontSizeMm.toFixed(
            2
          )}">${leftSix}</text>` +
          `<text x="${xRightSix.toFixed(2)}" y="${textBaselineY.toFixed(
            2
          )}" text-anchor="middle" font-family="ui-monospace, monospace" font-weight="700" font-size="${fontSizeMm.toFixed(
            2
          )}">${rightSix}</text>` +
          `</g>`;
      } else {
        // Code 128: штрихи начинаются с x=10, высота = 50
        const pathScaleY = barHmm / 50;
        const pathTranslateX = barStartMm - 10 * modMm;
        const fontSizeMm = Math.min(2.4, Math.max(1.3, modMm * 8.5));
        const textBaselineY = linTopMm + barHmm + fontSizeMm * 0.92;
        const centerX = (linearVisualLeftDots + linearVisualWidthDots / 2) / dotsPerMm;

        linearGroupSvg =
          `<g fill="#000000">` +
          `<g transform="translate(${pathTranslateX.toFixed(3)},${linTopMm.toFixed(
            3
          )}) scale(${modMm.toFixed(4)},${pathScaleY.toFixed(4)})"><path d="${barPathD}"/></g>` +
          `<text x="${centerX.toFixed(2)}" y="${textBaselineY.toFixed(
            2
          )}" text-anchor="middle" font-family="ui-monospace, monospace" font-weight="700" font-size="${fontSizeMm.toFixed(
            2
          )}">${gtin}</text>` +
          `</g>`;
      }
    }
  }

  const compositeSvg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${widthMm} ${heightMm}" width="100%" height="100%">` +
    `<rect x="0" y="0" width="${widthMm}" height="${heightMm}" fill="#ffffff"/>` +
    dmGroupSvg +
    linearGroupSvg +
    `</svg>`;

  return {
    data: fullPayload,
    svg: compositeSvg,
    matrixSize: { width: symbol.width, height: symbol.height },
    codeSizeMm: Number((codeWidthDots / dotsPerMm).toFixed(1)),
    totalPrintWidthMm: Number((totalGroupWidthDots / dotsPerMm).toFixed(1)),
    gtin,
    gtinPrinted,
    layoutWarning,
  };
}
