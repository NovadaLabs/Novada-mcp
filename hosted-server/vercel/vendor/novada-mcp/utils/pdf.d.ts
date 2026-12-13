export interface PdfExtractResult {
    text: string;
    pages: number;
    title?: string;
    author?: string;
}
/**
 * Extract text content from a PDF buffer.
 * Returns plain text with page breaks preserved.
 * Rejects PDFs larger than 10 MB to guard against malicious/huge files.
 */
export declare function extractPdf(buffer: Buffer): Promise<PdfExtractResult>;
/**
 * Whether a body starts with the PDF file signature "%PDF-" (claude surface round 5, N5: a PDF
 * reached through a redirect, or served as a generic octet-stream, is still a PDF).
 */
export declare function hasPdfSignature(data: unknown): boolean;
/** Detect if a URL or Content-Type header indicates a PDF */
export declare function isPdfResponse(url: string, contentType?: string): boolean;
//# sourceMappingURL=pdf.d.ts.map