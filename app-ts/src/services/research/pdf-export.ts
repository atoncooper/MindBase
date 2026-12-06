/**
 * PDF export: DOCX manuscript -> PDF through the existing office renderer.
 *
 * The rendering port (services/office-render/renderer.ts, OfficeRenderPort) is
 * assembled once by the composition root, either with LibreOffice (soffice) or
 * an HTTP converter (Gotenberg). This service is the thin, typed hop the writing
 * desk needs: feature-detect convertToPdf, map every failure onto a clear
 * AcademicError status ({detail} responses), and never pretend to have produced
 * a PDF when the renderer is unavailable.
 */

import type { OfficeRenderPort, PdfConversion } from "../office-render/renderer.js";
import { OfficeRenderError } from "../office-render/renderer.js";
import { AcademicError } from "./academic.js";

/** Result of a DOCX -> PDF conversion. */
export interface PdfExportResult {
  /** raw PDF bytes ("%PDF-" magic validated by the renderer) */
  bytes: Uint8Array;
  /** best-effort page count; undefined when the page tree is hidden in object streams */
  pageCount?: number;
}

/** Injected rendering port; absent = PDF export unavailable (503). */
export interface PdfExportDeps {
  renderer?: OfficeRenderPort;
}

/** The DOCX handed to the converter. */
export interface PdfExportInput {
  fileName: string;
  bytes: Uint8Array;
}

/**
 * DOCX -> PDF conversion service.
 *
 * Availability is a deployment property (LibreOffice/Gotenberg configured or
 * not), so the route layer can answer 503 with a readable message instead of
 * crashing: the manuscript itself stays downloadable as DOCX/Markdown/LaTeX.
 */
export class PdfExportService {
  constructor(private readonly deps: PdfExportDeps = {}) {}

  /** True when a renderer with convertToPdf is assembled. */
  get available(): boolean {
    const renderer = this.deps.renderer;
    return Boolean(renderer?.available && typeof renderer.convertToPdf === "function");
  }

  /** Human-readable reason PDF export is unavailable (for the 503 detail). */
  get unavailableReason(): string {
    const renderer = this.deps.renderer;
    if (!renderer) return "PDF 导出未启用：未装配文档渲染器（LibreOffice 或 Gotenberg）。";
    if (!renderer.available) {
      return "PDF 导出不可用：" + (renderer.unavailableReason ?? "文档渲染器未就绪。");
    }
    return "PDF 导出不可用：当前渲染器不支持 Office 转 PDF。";
  }

  /**
   * Converts one DOCX buffer to PDF.
   *
   * Throws AcademicError so the route maps it straight to {detail}:
   * - 503 renderer unavailable
   * - 422 source too large
   * - 504 conversion timeout
   * - 502 conversion failed
   */
  async convertDocx(input: PdfExportInput, options: { timeoutMs?: number } = {}): Promise<PdfExportResult> {
    if (!input.bytes || input.bytes.byteLength === 0) {
      throw new AcademicError(422, "PDF 导出失败：Word 文件为空");
    }
    if (!this.available) throw new AcademicError(503, this.unavailableReason);
    const renderer = this.deps.renderer!;
    let conversion: PdfConversion;
    try {
      conversion = await renderer.convertToPdf!(
        { fileName: input.fileName, bytes: input.bytes },
        options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {},
      );
    } catch (err) {
      throw this.mapRenderError(err);
    }
    if (!conversion.data || conversion.data.byteLength === 0) {
      throw new AcademicError(502, "PDF 导出失败：渲染器返回了空文件");
    }
    const magic = Buffer.from(conversion.data.subarray(0, 5)).toString("latin1");
    if (magic !== "%PDF-") {
      throw new AcademicError(502, "PDF 导出失败：渲染器返回的不是有效 PDF");
    }
    return { bytes: conversion.data, ...(conversion.pageCount !== undefined ? { pageCount: conversion.pageCount } : {}) };
  }

  /** Maps office-render failures onto status codes the UI can branch on. */
  private mapRenderError(err: unknown): AcademicError {
    if (err instanceof AcademicError) return err;
    if (err instanceof OfficeRenderError) {
      const status =
        err.code === "unavailable" ? 503 : err.code === "too_large" ? 422 : err.code === "timeout" ? 504 : 502;
      return new AcademicError(status, "PDF 导出失败：" + err.message);
    }
    return new AcademicError(502, "PDF 导出失败：" + (err instanceof Error ? err.message : String(err)));
  }
}
