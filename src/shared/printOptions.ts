import type { WebContentsPrintOptions } from 'electron';

/** Options the web app sends; same shape as its QZ Tray configuration. */
export type PrintHtmlOptions = {
  jobName?: string;
  units?: 'in' | 'cm' | 'mm';
  margins?: number | { top: number; right: number; bottom: number; left: number };
  copies?: number;
  colorType?: 'default' | 'color' | 'grayscale' | 'blackwhite';
  duplex?: 'one-sided' | 'long-edge' | 'short-edge';
  orientation?: 'portrait' | 'landscape' | 'reverse-landscape';
  size?: { width: number; height: number };
  density?: string;
  scaleContent?: boolean;
  rotation?: number;
  printerTray?: string | number;
  interpolation?: string;
};

const MM_PER_UNIT = { mm: 1, cm: 10, in: 25.4 } as const;

function toMm(value: number, units: PrintHtmlOptions['units']) {
  return value * MM_PER_UNIT[units || 'mm'];
}

/** Translates the QZ Tray options the web app already stores into Chromium print settings. */
export function toElectronPrintOptions(printerName: string | null | undefined, options: PrintHtmlOptions = {}): WebContentsPrintOptions {
  const result: WebContentsPrintOptions = { silent: true, printBackground: true };
  if (printerName) result.deviceName = printerName;
  if (Number.isInteger(options.copies) && (options.copies as number) > 0) result.copies = options.copies;
  if (options.orientation) result.landscape = options.orientation !== 'portrait';
  if (options.colorType === 'grayscale' || options.colorType === 'blackwhite') result.color = false;
  else if (options.colorType === 'color') result.color = true;
  if (options.duplex) result.duplexMode = options.duplex === 'long-edge' ? 'longEdge' : options.duplex === 'short-edge' ? 'shortEdge' : 'simplex';
  if (options.margins != null) {
    const margins = typeof options.margins === 'number'
      ? { top: options.margins, right: options.margins, bottom: options.margins, left: options.margins }
      : options.margins;
    // Chromium expects pixels at 96 dpi.
    const px = (value: number) => Math.max(0, Math.round((toMm(value || 0, options.units) / 25.4) * 96));
    result.margins = { marginType: 'custom', top: px(margins.top), right: px(margins.right), bottom: px(margins.bottom), left: px(margins.left) };
  }
  if (options.size?.width && options.size?.height) {
    // Chromium expects microns.
    result.pageSize = {
      width: Math.round(toMm(options.size.width, options.units) * 1000),
      height: Math.round(toMm(options.size.height, options.units) * 1000),
    };
  }
  return result;
}
