import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import BackspaceIcon from "../../assets/backspaceIcon";
import CameraScanner, {
  type CameraScannerHandle,
} from "../../components/CameraScanner/CameraScanner";
import { useCustomScanner } from "../../hooks/useCustomScanner";
import {
  generateDatamatrixTspl,
  GeneratedTsplResult,
  extractGtinFromMarkingCode,
  estimateAutoPrintWidthMm,
  computeMaxProportionalHeightMm,
} from "../../utils/tspl";
import {
  sendPrintJob,
  checkPrinter,
  listPrinters,
  CupsPrinterInfo,
  DEFAULT_CUPS_URL,
  DEFAULT_PRINTER,
  normalizeCupsUrl,
  normalizePrinterName,
} from "../../utils/printAgent";
import successSound from "../../assets/scanSuccess.mp3";
import styles from "./PrintDatamatrix.module.css";

interface PrintSettings {
  /** Имя выбранного принтера в CUPS */
  printerName: string;
  /** Адрес к серверу печати (по умолчанию /cups) */
  printerAddress: string;
  /** Ширина этикетки в мм */
  labelWidthMm: number;
  /** Высота этикетки в мм */
  labelHeightMm: number;
  /** Размер печати: высота в мм (по умолчанию 20 мм, ширина считается автоматически) */
  printHeightMm: number;
  /** Расстояние между DataMatrix и штрихкодом в мм */
  betweenCodesMm: number;
  /** Расстояние между этикетками на ленте (GAP) в мм, по умолчанию 2 */
  gapMm: number;
  /** Автопечать сразу после сканирования */
  autoPrint: boolean;
}

interface StepperRowProps {
  title: string;
  value: number;
  min: number;
  max: number;
  step: number;
  isFirst?: boolean;
  isLast?: boolean;
  onChange: (next: number) => void;
}

/**
 * Простой складской контрол `− [ число мм ] +`:
 * удобно нажимать большими кнопками и можно ввести число вручную без прилипающего нуля.
 */
const StepperRow: React.FC<StepperRowProps> = ({
  title,
  value,
  min,
  max,
  step,
  isFirst = false,
  isLast = false,
  onChange,
}) => {
  const [rawText, setRawText] = useState<string>(String(value));

  useEffect(() => {
    setRawText(String(value));
  }, [value]);

  const clampAndRound = (num: number): number => {
    const clamped = Math.max(min, Math.min(max, num));
    return step < 1 ? Number(clamped.toFixed(1)) : Math.round(clamped);
  };

  const handleStep = (delta: number) => {
    const next = clampAndRound(value + delta);
    onChange(next);
    setRawText(String(next));
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const text = e.target.value.replace(",", ".");
    if (!/^\d*\.?\d*$/.test(text)) return;
    setRawText(text);
    if (text !== "" && !text.endsWith(".")) {
      const parsed = Number(text);
      if (!Number.isNaN(parsed)) {
        onChange(parsed);
      }
    }
  };

  const handleBlur = () => {
    const parsed = Number(rawText);
    const fixed =
      Number.isNaN(parsed) || rawText === "" ? min : clampAndRound(parsed);
    onChange(fixed);
    setRawText(String(fixed));
  };

  return (
    <div
      className={`${styles.settingRow} ${
        isFirst ? styles.settingRowFirst : ""
      } ${isLast ? styles.settingRowLast : ""}`}
    >
      <span className={styles.settingTitle}>{title}</span>

      <div className={styles.stepperGroup}>
        <button
          type="button"
          className={styles.stepperBtn}
          onClick={() => handleStep(-step)}
          disabled={value <= min}
          aria-label={`Уменьшить: ${title}`}
        >
          −
        </button>

        <label className={styles.stepperValueWrap}>
          <input
            type="text"
            inputMode={step < 1 ? "decimal" : "numeric"}
            className={styles.stepperInput}
            value={rawText}
            onFocus={(e) => e.target.select()}
            onChange={handleInputChange}
            onBlur={handleBlur}
            aria-label={title}
          />
          <span className={styles.stepperUnit}>мм</span>
        </label>

        <button
          type="button"
          className={styles.stepperBtn}
          onClick={() => handleStep(step)}
          disabled={value >= max}
          aria-label={`Увеличить: ${title}`}
        >
          +
        </button>
      </div>
    </div>
  );
};

const SETTINGS_STORAGE_KEY = "datamatrix_print_settings_v3";
const LEGACY_V2_KEY = "datamatrix_print_settings_v2";
const LEGACY_PROFILES_KEY = "datamatrix_printer_profiles_v1";
const LEGACY_V6_KEY = "datamatrix_printer_settings_v6";

const DEFAULT_SETTINGS: PrintSettings = {
  printerName: DEFAULT_PRINTER,
  printerAddress: DEFAULT_CUPS_URL,
  labelWidthMm: 58,
  labelHeightMm: 40,
  printHeightMm: 20,
  betweenCodesMm: 3,
  gapMm: 2,
  autoPrint: true,
};

function toPrintCode(raw: string): string {
  return raw.replace(/<GS>/gi, "\x1d").trim();
}

function loadSavedSettings(): PrintSettings {
  try {
    const stored = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored) as Partial<PrintSettings>;
      return {
        ...DEFAULT_SETTINGS,
        ...parsed,
        printerName: normalizePrinterName(parsed.printerName),
        printerAddress: normalizeCupsUrl(parsed.printerAddress),
      };
    }

    const legacyV2Raw = localStorage.getItem(LEGACY_V2_KEY);
    if (legacyV2Raw) {
      const v2 = JSON.parse(legacyV2Raw) as Partial<PrintSettings>;
      const migratedHeight =
        !v2.printHeightMm || v2.printHeightMm === 18 ? 20 : v2.printHeightMm;
      return {
        ...DEFAULT_SETTINGS,
        ...v2,
        printerName: normalizePrinterName(v2.printerName),
        printHeightMm: migratedHeight,
        printerAddress: normalizeCupsUrl(v2.printerAddress),
      };
    }

    const prevProfilesRaw = localStorage.getItem(LEGACY_PROFILES_KEY);
    if (prevProfilesRaw) {
      const parsed = JSON.parse(prevProfilesRaw) as {
        profiles?: Array<Record<string, unknown>>;
        activeProfileId?: string;
        autoPrint?: boolean;
      };
      const active =
        parsed.profiles?.find((p) => p.id === parsed.activeProfileId) ||
        parsed.profiles?.[0];
      if (active) {
        return {
          ...DEFAULT_SETTINGS,
          printerName: String(active.printerName || DEFAULT_PRINTER),
          printerAddress: normalizeCupsUrl(String(active.cupsUrl || DEFAULT_CUPS_URL)),
          labelWidthMm: Number(active.labelWidthMm) || 58,
          labelHeightMm: Number(active.labelHeightMm) || 40,
          printHeightMm: Number(active.codeSizeMm) || 20,
          gapMm: typeof active.gapMm === "number" ? active.gapMm : 2,
          autoPrint: typeof parsed.autoPrint === "boolean" ? parsed.autoPrint : true,
        };
      }
    }

    const legacyV6Raw = localStorage.getItem(LEGACY_V6_KEY);
    if (legacyV6Raw) {
      const v6 = JSON.parse(legacyV6Raw) as Record<string, unknown>;
      return {
        ...DEFAULT_SETTINGS,
        printerName: String(v6.printerName || DEFAULT_PRINTER),
        printerAddress: normalizeCupsUrl(String(v6.cupsUrl || DEFAULT_CUPS_URL)),
        printHeightMm: Number(v6.codeWidthMm) || 20,
        gapMm: typeof v6.gapMm === "number" ? v6.gapMm : 2,
        autoPrint: typeof v6.autoPrint === "boolean" ? v6.autoPrint : true,
      };
    }
  } catch {
    // fallback
  }
  return DEFAULT_SETTINGS;
}

export const PrintDatamatrix: React.FC = () => {
  const navigate = useNavigate();
  const scannerRef = useRef<CameraScannerHandle>(null);
  const successAudio = useMemo(() => new Audio(successSound), []);

  const [settings, setSettings] = useState<PrintSettings>(loadSavedSettings);
  const [draft, setDraft] = useState<PrintSettings>(settings);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isEditingAddress, setIsEditingAddress] = useState(false);

  const [cupsPrinters, setCupsPrinters] = useState<CupsPrinterInfo[]>([]);
  const [isLoadingPrinters, setIsLoadingPrinters] = useState(false);

  // Непустая начальная строка нужна для корректной активации слушателя клавиатуры ТСД
  const [scannerReadySeed, setScannerReadySeed] = useState<string>(" ");
  const [scannedCode, setScannedCode] = useState<string>("");
  const [svgPreview, setSvgPreview] = useState<string>("");
  const [tsplResult, setTsplResult] = useState<GeneratedTsplResult | null>(null);
  const [copies, setCopies] = useState<number>(1);
  const [isPrinting, setIsPrinting] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<{
    type: "success" | "error" | "printing";
    text: string;
  } | null>(null);
  const [printerOnline, setPrinterOnline] = useState<boolean>(true);

  useEffect(() => {
    setScannerReadySeed("ready");
  }, []);

  const persistSettings = useCallback((next: PrintSettings) => {
    setSettings(next);
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
  }, []);

  const loadPrintersFromCups = useCallback(async (address: string) => {
    setIsLoadingPrinters(true);
    const list = await listPrinters(address);
    setCupsPrinters(list);
    setIsLoadingPrinters(false);
  }, []);

  const verifyPrinter = useCallback(
    async (address?: string, name?: string) => {
      const res = await checkPrinter(
        address || settings.printerAddress,
        name || settings.printerName
      );
      setPrinterOnline(res.online);
    },
    [settings.printerAddress, settings.printerName]
  );

  useEffect(() => {
    verifyPrinter();
    loadPrintersFromCups(settings.printerAddress);
  }, [verifyPrinter, loadPrintersFromCups, settings.printerAddress]);

  const printerOptions = useMemo(() => {
    const map = new Map<string, CupsPrinterInfo>();
    for (const p of cupsPrinters) {
      map.set(p.name, p);
    }
    const activeName = settings.printerName.trim();
    if (activeName && !map.has(activeName)) {
      map.set(activeName, { name: activeName, isLabelPrinter: true });
    }
    const draftName = draft.printerName.trim();
    if (draftName && !map.has(draftName)) {
      map.set(draftName, { name: draftName, isLabelPrinter: true });
    }
    return Array.from(map.values());
  }, [cupsPrinters, settings.printerName, draft.printerName]);

  const buildLabel = useCallback(
    async (code: string, cfg: PrintSettings, numCopies: number) => {
      return generateDatamatrixTspl(code, {
        widthMm: cfg.labelWidthMm,
        heightMm: cfg.labelHeightMm,
        printHeightMm: cfg.printHeightMm,
        betweenCodesMm: cfg.betweenCodesMm,
        gapMm: cfg.gapMm,
        copies: numCopies,
      });
    },
    []
  );

  useEffect(() => {
    if (!scannedCode) return;
    let cancelled = false;
    buildLabel(scannedCode, settings, 1)
      .then((res) => {
        if (!cancelled) {
          setTsplResult(res);
          setSvgPreview(res.svg);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [scannedCode, settings, buildLabel]);

  const handlePrint = useCallback(
    async (codeToPrint?: string, printCopies?: number) => {
      const code = toPrintCode(codeToPrint || scannedCode);
      const numCopies = printCopies ?? copies;
      if (!code || isPrinting) return;

      setScannedCode(code);
      setIsPrinting(true);
      setStatusMessage({
        type: "printing",
        text: `Отправка на «${settings.printerName}»...`,
      });

      try {
        const genResult = await buildLabel(code, settings, numCopies);
        setTsplResult(genResult);
        setSvgPreview(genResult.svg);

        const res = await sendPrintJob({
          agentUrl: settings.printerAddress,
          printerName: settings.printerName,
          rawDocument: genResult.data,
        });

        if (res.success) {
          setPrinterOnline(true);
          setStatusMessage({
            type: "success",
            text: `Напечатано (${settings.printerName}): ${numCopies} шт.${
              res.jobId ? ` ${res.jobId}` : ""
            }`,
          });
        } else {
          setPrinterOnline(false);
          setStatusMessage({
            type: "error",
            text: `Ошибка печати: ${res.error || "Неизвестная ошибка"}`,
          });
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "Ошибка генерации";
        setStatusMessage({
          type: "error",
          text: `Ошибка формирования: ${msg}`,
        });
      } finally {
        setIsPrinting(false);
      }
    },
    [scannedCode, copies, isPrinting, settings, buildLabel]
  );

  const processScannedCode = useCallback(
    async (rawCode: string) => {
      if (!rawCode || !rawCode.trim()) return;

      const code = toPrintCode(rawCode);
      if (!code) return;

      successAudio.play().catch(() => {});
      setScannedCode(code);
      setStatusMessage(null);

      try {
        const res = await buildLabel(code, settings, 1);
        setTsplResult(res);
        setSvgPreview(res.svg);

        if (settings.autoPrint) {
          handlePrint(code, copies);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "Некорректный КМ";
        setStatusMessage({
          type: "error",
          text: `Ошибка КМ: ${msg}`,
        });
      }
    },
    [settings, buildLabel, copies, handlePrint, successAudio]
  );

  useCustomScanner((code) => {
    if (scannerReadySeed) {
      processScannedCode(code);
    }
  }, !isSettingsOpen);

  const handleCameraScan = (codes: string[]) => {
    if (codes && codes.length > 0) {
      processScannedCode(codes[0]);
    }
  };

  const handleQuickPrinterSwitch = (nextPrinterName: string) => {
    const next: PrintSettings = { ...settings, printerName: nextPrinterName };
    persistSettings(next);
    verifyPrinter(next.printerAddress, nextPrinterName);
  };

  const handleOpenSettings = () => {
    setDraft(settings);
    setIsEditingAddress(false);
    setIsSettingsOpen(true);
    loadPrintersFromCups(settings.printerAddress);
  };

  const safeDraftWidth = Number(draft.labelWidthMm) || 58;
  const safeDraftHeight = Number(draft.labelHeightMm) || 40;
  const safeDraftPrintHeight = Number(draft.printHeightMm) || 20;
  const safeDraftBetween = Number(draft.betweenCodesMm) ?? 3;

  const maxProportionalHeightMm = useMemo(
    () =>
      computeMaxProportionalHeightMm({
        labelWidthMm: safeDraftWidth,
        labelHeightMm: safeDraftHeight,
        betweenCodesMm: safeDraftBetween,
      }),
    [safeDraftWidth, safeDraftHeight, safeDraftBetween]
  );

  const handleSaveSettings = () => {
    const labelWidthMm = Math.max(15, Math.min(150, Number(draft.labelWidthMm) || 58));
    const labelHeightMm = Math.max(15, Math.min(150, Number(draft.labelHeightMm) || 40));
    const betweenCodesMm = Math.max(0, Math.min(40, Number(draft.betweenCodesMm) ?? 3));
    const maxPrintHeight = computeMaxProportionalHeightMm({
      labelWidthMm,
      labelHeightMm,
      betweenCodesMm,
    });
    const printHeightMm = Math.max(
      8,
      Math.min(maxPrintHeight, Number(draft.printHeightMm) || 20)
    );
    const gapMm = Math.max(0, Math.min(25, Number(draft.gapMm) ?? 2));
    const printerAddress = normalizeCupsUrl(draft.printerAddress);
    const printerName = draft.printerName.trim() || DEFAULT_PRINTER;

    const normalized: PrintSettings = {
      ...draft,
      printerName,
      printerAddress,
      labelWidthMm,
      labelHeightMm,
      printHeightMm,
      betweenCodesMm,
      gapMm,
    };

    persistSettings(normalized);
    setIsSettingsOpen(false);
    verifyPrinter(normalized.printerAddress, normalized.printerName);
  };

  const autoWidthPreviewMm = useMemo(
    () =>
      estimateAutoPrintWidthMm({
        labelWidthMm: safeDraftWidth,
        labelHeightMm: safeDraftHeight,
        printHeightMm: safeDraftPrintHeight,
        betweenCodesMm: safeDraftBetween,
      }),
    [safeDraftWidth, safeDraftHeight, safeDraftPrintHeight, safeDraftBetween]
  );

  const isExceedingWidthLimit = safeDraftPrintHeight > maxProportionalHeightMm;
  const isTooNarrowForDual = safeDraftWidth < 26 + safeDraftBetween;

  const labelRatioStyle = useMemo(
    () =>
      ({
        "--label-ratio": `${settings.labelWidthMm} / ${settings.labelHeightMm}`,
      }) as React.CSSProperties,
    [settings.labelWidthMm, settings.labelHeightMm]
  );

  const extractedGtin = useMemo(
    () => (scannedCode ? extractGtinFromMarkingCode(scannedCode) : null),
    [scannedCode]
  );

  const renderFormattedCode = (code: string) => {
    if (!code) return null;
    const parts = code.split("\x1d");
    return parts.map((part, index) => (
      <React.Fragment key={index}>
        {index > 0 && <span className={styles.gsSymbol}>&lt;GS&gt;</span>}
        <span>{part}</span>
      </React.Fragment>
    ));
  };

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <button
            type="button"
            className={styles.backButton}
            onClick={() => navigate("/workmode")}
            aria-label="Назад"
          >
            <BackspaceIcon color="#ffffff" />
          </button>
          <h1 className={styles.title}>Печать DataMatrix</h1>
        </div>

        <button
          type="button"
          className={styles.settingsButton}
          onClick={handleOpenSettings}
          aria-label="Настройки печати"
        >
          ⚙️
        </button>
      </header>

      <main className={styles.content}>
        <div className={styles.printerBar}>
          <div className={styles.printerSwitchGroup}>
            <span
              className={`${styles.statusIndicator} ${
                !printerOnline ? styles.statusIndicatorOffline : ""
              }`}
              title={printerOnline ? "Принтер на связи" : "Нет связи с принтером"}
            />
            <select
              className={styles.printerQuickSelect}
              value={settings.printerName}
              onChange={(e) => handleQuickPrinterSwitch(e.target.value)}
              aria-label="Выбор принтера"
            >
              {printerOptions.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                  {p.makeAndModel ? ` (${p.makeAndModel})` : ""}
                </option>
              ))}
            </select>
          </div>

          <span className={styles.printerMeta}>
            {settings.labelWidthMm}×{settings.labelHeightMm} мм •{" "}
            {printerOnline ? "Готов" : "Нет связи"}
          </span>
        </div>

        {statusMessage && (
          <div
            className={`${styles.statusMessage} ${
              statusMessage.type === "success"
                ? styles.statusSuccess
                : statusMessage.type === "error"
                ? styles.statusError
                : styles.statusPrinting
            }`}
          >
            {statusMessage.text}
          </div>
        )}

        <div className={styles.previewSection}>
          <div className={styles.labelContainer}>
            <span className={styles.labelBadge}>
              Этикетка {settings.labelWidthMm}×{settings.labelHeightMm} мм • зазор{" "}
              {settings.gapMm} мм
            </span>
            <div className={styles.labelPreview} style={labelRatioStyle}>
              {svgPreview ? (
                <div
                  className={styles.barcodeSvgWrapper}
                  dangerouslySetInnerHTML={{ __html: svgPreview }}
                />
              ) : (
                <div className={styles.placeholderText}>
                  Отсканируйте код лазером ТСД или камерой
                </div>
              )}
            </div>
          </div>

          {tsplResult?.layoutWarning && (
            <div className={styles.layoutWarning}>{tsplResult.layoutWarning}</div>
          )}

          {scannedCode && (
            <div className={styles.codeDetailsCard}>
              {extractedGtin && (
                <div className={styles.gtinHighlightRow}>
                  <span>Штрихкод (GTIN):</span>
                  <span className={styles.gtinValue}>{extractedGtin}</span>
                </div>
              )}
              <div className={styles.codeText}>{renderFormattedCode(scannedCode)}</div>
              <div className={styles.codeMetaRow}>
                <span>Длина КМ: {scannedCode.length} симв.</span>
                {tsplResult && (
                  <span>
                    Печать: {tsplResult.totalPrintWidthMm}×{tsplResult.codeSizeMm} мм
                  </span>
                )}
              </div>
            </div>
          )}
        </div>

        <div className={styles.optionsRow}>
          <div className={styles.copiesControl}>
            <span>Копии:</span>
            <button
              type="button"
              className={styles.copiesButton}
              onClick={() => setCopies((c) => Math.max(1, c - 1))}
              disabled={copies <= 1}
            >
              −
            </button>
            <span className={styles.copiesValue}>{copies}</span>
            <button
              type="button"
              className={styles.copiesButton}
              onClick={() => setCopies((c) => Math.min(99, c + 1))}
            >
              +
            </button>
          </div>

          <label className={styles.autoPrintToggle}>
            <input
              type="checkbox"
              checked={settings.autoPrint}
              onChange={(e) => {
                persistSettings({
                  ...settings,
                  autoPrint: e.target.checked,
                });
              }}
            />
            <span>при скане</span>
          </label>
        </div>
      </main>

      <footer className={styles.footer}>
        <button
          type="button"
          className={styles.scanCameraBtn}
          onClick={() => scannerRef.current?.open()}
        >
          📷 Камера
        </button>

        <button
          type="button"
          className={styles.printBtn}
          onClick={() => handlePrint()}
          disabled={!scannedCode || isPrinting}
        >
          🖨️ {isPrinting ? "Печать..." : "Печать"}
        </button>
      </footer>

      <CameraScanner
        ref={scannerRef}
        onScan={handleCameraScan}
        formats={["DataMatrix"]}
        closeOnScan={true}
        rawOutput={true}
        forceZXing={true}
        fullscreen={true}
        className={styles.hiddenScanButton}
      />

      {isSettingsOpen && (
        <div
          className={styles.modalOverlay}
          onClick={() => setIsSettingsOpen(false)}
        >
          <div
            className={styles.modalSheet}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.modalHeader}>
              <h3 className={styles.modalTitle}>Настройки печати</h3>
              <button
                type="button"
                className={styles.modalCloseBtn}
                onClick={() => setIsSettingsOpen(false)}
                aria-label="Закрыть настройки"
              >
                ✕
              </button>
            </div>

            <div className={styles.modalBody}>
              {/* 1. ПРИНТЕР И АДРЕС */}
              <div className={styles.groupBlock}>
                <h4 className={styles.groupLabel}>1. Принтер</h4>
                <div className={styles.groupCard}>
                  <div className={styles.printerSelectRow}>
                    <select
                      className={styles.selectControl}
                      value={draft.printerName}
                      onChange={(e) =>
                        setDraft({ ...draft, printerName: e.target.value })
                      }
                      aria-label="Принтер"
                    >
                      {printerOptions.map((p) => (
                        <option key={p.name} value={p.name}>
                          {p.name}
                          {p.makeAndModel ? ` (${p.makeAndModel})` : ""}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className={styles.refreshSquareBtn}
                      onClick={() => loadPrintersFromCups(draft.printerAddress)}
                      title="Обновить список принтеров"
                      aria-label="Обновить список принтеров"
                    >
                      {isLoadingPrinters ? "…" : "↻"}
                    </button>
                  </div>

                  <div className={styles.addressSummaryRow}>
                    <span className={styles.addressSummaryText}>
                      Адрес:{" "}
                      <span className={styles.addressSummaryCode}>
                        {draft.printerAddress || "/cups"}
                      </span>
                    </span>
                    <button
                      type="button"
                      className={styles.addressToggleBtn}
                      onClick={() => setIsEditingAddress((v) => !v)}
                    >
                      {isEditingAddress ? "Готово" : "Изменить"}
                    </button>
                  </div>

                  {isEditingAddress && (
                    <div className={styles.addressEditBox}>
                      <input
                        className={styles.textInput}
                        value={draft.printerAddress}
                        onChange={(e) =>
                          setDraft({ ...draft, printerAddress: e.target.value })
                        }
                        onBlur={() => loadPrintersFromCups(draft.printerAddress)}
                        placeholder="/cups или https://хост/cups"
                        aria-label="Адрес к принтеру"
                        autoFocus
                      />
                    </div>
                  )}
                </div>
              </div>

              {/* 2. ЭТИКЕТКА (ЛЕНТА В ПРИНТЕРЕ) */}
              <div className={styles.groupBlock}>
                <h4 className={styles.groupLabel}>2. Этикетка на ленте</h4>
                <div className={styles.groupCard}>
                  <StepperRow
                    isFirst
                    title="Ширина этикетки"
                    value={draft.labelWidthMm}
                    min={15}
                    max={150}
                    step={1}
                    onChange={(v) => setDraft({ ...draft, labelWidthMm: v })}
                  />

                  <StepperRow
                    title="Высота этикетки"
                    value={draft.labelHeightMm}
                    min={15}
                    max={150}
                    step={1}
                    onChange={(v) => setDraft({ ...draft, labelHeightMm: v })}
                  />

                  <StepperRow
                    isLast
                    title="Между этикетками"
                    value={draft.gapMm}
                    min={0}
                    max={25}
                    step={0.5}
                    onChange={(v) => setDraft({ ...draft, gapMm: v })}
                  />
                </div>
              </div>

              {/* 3. КОНФИГУРАЦИЯ КОДОВ */}
              <div className={styles.groupBlock}>
                <h4 className={styles.groupLabel}>3. Размер печати</h4>
                <div className={styles.groupCard}>
                  <StepperRow
                    isFirst
                    title="Высота печати"
                    value={draft.printHeightMm}
                    min={8}
                    max={maxProportionalHeightMm}
                    step={1}
                    onChange={(v) => setDraft({ ...draft, printHeightMm: v })}
                  />

                  <div className={styles.settingRow}>
                    <span className={styles.settingTitle}>Ширина печати</span>
                    <div
                      className={`${styles.autoValuePill} ${
                        isTooNarrowForDual || isExceedingWidthLimit
                          ? styles.autoValuePillWarn
                          : ""
                      }`}
                    >
                      {isTooNarrowForDual
                        ? `Только DM (~${autoWidthPreviewMm} мм)`
                        : isExceedingWidthLimit
                        ? `Макс. ${maxProportionalHeightMm} мм выс.`
                        : `Авто (~${autoWidthPreviewMm} мм)`}
                    </div>
                  </div>

                  <StepperRow
                    isLast
                    title="Между кодами"
                    value={draft.betweenCodesMm}
                    min={0}
                    max={40}
                    step={0.5}
                    onChange={(v) => setDraft({ ...draft, betweenCodesMm: v })}
                  />
                </div>
              </div>
            </div>

            <div className={styles.modalFooter}>
              <button
                type="button"
                className={styles.modalCancelBtn}
                onClick={() => setIsSettingsOpen(false)}
              >
                Отмена
              </button>
              <button
                type="button"
                className={styles.modalSaveBtn}
                onClick={handleSaveSettings}
              >
                Сохранить
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default PrintDatamatrix;
