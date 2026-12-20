import { withPage } from './pool.js';

/**
 * HTML in, a PDF or a picture out — Chromium's own renderer, through the one
 * pooled browser.
 *
 * `pdf.create` renders a page an operator typed; the product nodes render the
 * pages they lay out; the promo node renders post designs at exact sizes. One
 * implementation, so a fix to waiting or margins reaches all of them.
 */

// Evaluated as strings: the code runs in the page, and this package's lib is
// Node's, not the DOM's (the same choice as the screenshot node).
const FONTS_READY = 'document.fonts ? document.fonts.ready.then(() => true) : true';

export interface PdfOptions {
  format?: 'A4' | 'Letter' | 'Legal' | 'A3' | 'A5';
  landscape?: boolean;
  printBackground?: boolean;
  /** Page margin in millimetres. The product layout sets 0 and draws its own margins in CSS. */
  marginMm?: number;
  scale?: number;
  /** Header/footer templates, Chromium's `displayHeaderFooter` — page numbers are `<span class="pageNumber">`. */
  headerTemplate?: string;
  footerTemplate?: string;
  /** Use the page's own `@page` size rather than `format`. */
  preferCssPageSize?: boolean;
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle';
  timeoutMs?: number;
}

export async function renderHtmlToPdf(html: string, options: PdfOptions = {}): Promise<Buffer> {
  return withPage({ viewportWidth: 1280, viewportHeight: 1024 }, async (page) => {
    await page.setContent(html, { waitUntil: options.waitUntil ?? 'load', timeout: options.timeoutMs ?? 45_000 });
    // Web fonts finish after `load` more often than not; a PDF printed before
    // them falls back to Times for the whole document.
    await page.evaluate(FONTS_READY).catch(() => undefined);
    const margin = `${options.marginMm ?? 10}mm`;
    const headerFooter = Boolean(options.headerTemplate || options.footerTemplate);
    return Buffer.from(
      await page.pdf({
        format: options.format ?? 'A4',
        landscape: options.landscape ?? false,
        printBackground: options.printBackground ?? true,
        scale: options.scale ?? 1,
        preferCSSPageSize: options.preferCssPageSize ?? false,
        margin: { top: margin, right: margin, bottom: margin, left: margin },
        ...(headerFooter
          ? {
              displayHeaderFooter: true,
              headerTemplate: options.headerTemplate ?? '<span></span>',
              footerTemplate: options.footerTemplate ?? '<span></span>',
            }
          : {}),
      }),
    );
  });
}

export interface ScreenshotOptions {
  width: number;
  height: number;
  /** The whole scrollable page rather than the viewport. */
  fullPage?: boolean;
  deviceScaleFactor?: number;
  type?: 'png' | 'jpeg';
  quality?: number;
  timeoutMs?: number;
}

export async function screenshotHtml(html: string, options: ScreenshotOptions): Promise<Buffer> {
  return withPage(
    { viewportWidth: options.width, viewportHeight: options.height, deviceScaleFactor: options.deviceScaleFactor ?? 1 },
    async (page) => {
      await page.setContent(html, { waitUntil: 'load', timeout: options.timeoutMs ?? 30_000 });
      await page.evaluate(FONTS_READY).catch(() => undefined);
      return Buffer.from(
        await page.screenshot({
          fullPage: options.fullPage ?? false,
          type: options.type ?? 'png',
          ...(options.type === 'jpeg' ? { quality: options.quality ?? 90 } : {}),
        }),
      );
    },
  );
}

/**
 * Several pictures of one long page, one viewport tall each, top to bottom —
 * how the quality checker *looks* at a document the way a buyer scrolls it.
 */
export async function screenshotPages(html: string, options: { width: number; height: number; maxShots: number; timeoutMs?: number }): Promise<Buffer[]> {
  return withPage({ viewportWidth: options.width, viewportHeight: options.height }, async (page) => {
    await page.setContent(html, { waitUntil: 'load', timeout: options.timeoutMs ?? 30_000 });
    const total = (await page.evaluate('document.documentElement.scrollHeight')) as number;
    const shots: Buffer[] = [];
    const count = Math.min(options.maxShots, Math.max(1, Math.ceil(total / options.height)));
    // Spread evenly over the document rather than the first N screens: the
    // end of a workbook is where a model runs out of steam.
    for (let index = 0; index < count; index += 1) {
      const y = count === 1 ? 0 : Math.round(((total - options.height) * index) / (count - 1));
      await page.evaluate(`window.scrollTo(0, ${Math.max(0, y)})`);
      shots.push(Buffer.from(await page.screenshot({ type: 'jpeg', quality: 70 })));
    }
    return shots;
  });
}
