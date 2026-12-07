import PDFDocument from "pdfkit";
import path from "node:path";
import { Quotations } from "../entities/Quotation.entity";
import { buildQuotationPreview, QuotationPreviewCell } from "./QuotationExport.Service";

type Preview = Awaited<ReturnType<typeof buildQuotationPreview>>;
type PdfRow = Preview["rows"][number] & { sourceIndex: number };
type Bounds = { x: number; width: number };
type TextRun = NonNullable<QuotationPreviewCell["richText"]>[number];
type RichLine = { width: number; height: number; runs: (TextRun & { width: number; height: number })[] };

const fonts = path.resolve(__dirname, "../../../../assets/fonts");
const pageSize: [number, number] = [1080, 2520];
const sideMargin = 17.5;
const topMargin = 53.5;
const padding = 2;
const defaultColor = "#004552";
const sheetScale = 0.66;
const maxTextHeight = 380;

function applyFont(doc: PDFKit.PDFDocument, cell: QuotationPreviewCell, width: number, runFont?: QuotationPreviewCell["font"]) {
    const font = runFont ? { ...cell.font, ...runFont } : cell.font;
    const variant = font.bold ? (font.italic ? "BoldItalic" : "Bold") : (font.italic ? "Italic" : "Regular");
    const fontSize = (font.size ?? cell.font.size ?? 10) * sheetScale;
    doc.font(variant).fontSize(fontSize).fillColor(font.color ?? cell.font.color ?? defaultColor);
    if (cell.text && (cell.address === "H15" || /^[\d.,-]+ VND$/.test(cell.text)) && !runFont) {
        const ratio = textOptions(cell, width).width / doc.widthOfString(cell.text);
        if (ratio < 1) doc.fontSize(Math.max(5, fontSize * ratio * 0.99));
    }
}

function textOptions(cell: QuotationPreviewCell, width: number): PDFKit.Mixins.TextOptions {
    const align = cell.horizontal === "centerContinuous" ? "center" : cell.horizontal;
    return {
        width: Math.max(1, width - 2 * padding - (cell.indent ?? 0) * 5),
        align: align === "left" || align === "center" || align === "right" || align === "justify" ? align : "left"
    };
}

function layoutRichText(doc: PDFKit.PDFDocument, cell: QuotationPreviewCell, width: number) {
    const available = textOptions(cell, width).width;
    const lines: RichLine[] = [];
    const emptyLine = (): RichLine => ({ width: 0, height: 0, runs: [] });
    let line = emptyLine();
    const finishLine = () => {
        lines.push({ ...line, height: line.height || doc.currentLineHeight(true) });
        line = emptyLine();
    };
    for (const run of cell.richText) {
        applyFont(doc, cell, width, run.font);
        for (const word of run.text.split(/(\r\n|\r|\n|[^\S\r\n]+)/)) {
            if (!word) continue;
            if (/\r|\n/.test(word)) {
                finishLine();
                continue;
            }
            const wordWidth = doc.widthOfString(word);
            if (line.width && line.width + wordWidth > available) finishLine();
            if (!line.width && !word.trim()) continue;
            const height = doc.currentLineHeight(true);
            line.runs.push({ ...run, text: word, width: wordWidth, height });
            line.width += wordWidth;
            line.height = Math.max(line.height, height);
        }
    }
    if (line.runs.length) finishLine();
    return lines;
}

function measureCell(doc: PDFKit.PDFDocument, cell: QuotationPreviewCell, width: number) {
    applyFont(doc, cell, width);
    const textHeight = cell.richText?.length
        ? layoutRichText(doc, cell, width).reduce((sum, line) => sum + line.height, 1)
        : cell.text ? doc.heightOfString(cell.text, textOptions(cell, width)) + 1 : 0;
    return textHeight + imageHeight(cell, width) + (cell.text ? 2 * padding : 0);
}

function imageHeight(cell: QuotationPreviewCell, width: number) {
    if (!cell.image) return 0;
    const target = cell.colSpan === 8 ? 167.97 : cell.address === "A2" ? 41.13 : 117.43;
    return Math.min(target, (width - 2 * padding) * cell.image.height / cell.image.width);
}

function splitCell(doc: PDFKit.PDFDocument, cell: QuotationPreviewCell, width: number) {
    if (measureCell(doc, cell, width) <= maxTextHeight + 2 * padding || !cell.text) return [cell.text];
    const options = textOptions(cell, width);
    const characters = Array.from(cell.text);
    const pieces: string[] = [];
    for (let start = 0; start < characters.length;) {
        let low = start + 1;
        let high = characters.length;
        while (low < high) {
            const middle = Math.ceil((low + high) / 2);
            if (doc.heightOfString(characters.slice(start, middle).join(""), options) <= maxTextHeight) low = middle;
            else high = middle - 1;
        }
        const remaining = characters.slice(start, low).join("");
        const boundary = low < characters.length ? Math.max(remaining.lastIndexOf("\n"), remaining.lastIndexOf(" ")) : -1;
        const end = boundary > remaining.length / 2 ? start + Array.from(remaining.slice(0, boundary + 1)).length : low;
        pieces.push(characters.slice(start, end).join("").replace(/[ \n]$/, ""));
        start = end;
    }
    return pieces;
}

function prepareRows(doc: PDFKit.PDFDocument, rows: Preview["rows"], bounds: (cell: QuotationPreviewCell) => Bounds) {
    let mergedThrough = -1;
    return rows.flatMap((row, sourceIndex): PdfRow[] => {
        const span = Math.max(1, ...row.cells.map(cell => cell.rowSpan ?? 1));
        if (span > 1 || sourceIndex <= mergedThrough) {
            mergedThrough = Math.max(mergedThrough, sourceIndex + span - 1);
            return [{ ...row, sourceIndex }];
        }
        const parts = row.cells.map(cell => splitCell(doc, cell, bounds(cell).width));
        return Array.from({ length: Math.max(1, ...parts.map(part => part.length)) }, (_, index) => ({
            sourceIndex,
            height: index === 0 ? row.height : 0,
            cells: row.cells.map((cell, column) => ({
                ...cell, text: parts[column][index] ?? "",
                richText: parts[column].length === 1 && index === 0 ? cell.richText : undefined,
                image: index === 0 ? cell.image : undefined
            }))
        }));
    });
}

function drawText(doc: PDFKit.PDFDocument, cell: QuotationPreviewCell, left: number, top: number, width: number) {
    const options = textOptions(cell, width);
    if (!cell.richText?.length) {
        applyFont(doc, cell, width);
        doc.text(cell.text, left, top, options);
        return;
    }
    for (const line of layoutRichText(doc, cell, width)) {
        const spare = Math.max(0, options.width - line.width);
        let x = left + (options.align === "right" ? spare : options.align === "center" ? spare / 2 : 0);
        for (const run of line.runs) {
            applyFont(doc, cell, width, run.font);
            doc.text(run.text, x, top + line.height - run.height, { lineBreak: false });
            x += run.width;
        }
        top += line.height;
    }
}

function drawSheet(doc: PDFKit.PDFDocument, preview: Preview) {
    const contentWidth = doc.page.width - sideMargin * 2;
    const totalWidth = preview.widths.reduce((sum, width) => sum + width, 0);
    const positions = preview.widths.reduce((edges, width) => [...edges, edges[edges.length - 1] + contentWidth * width / totalWidth], [sideMargin]);
    const bounds = (cell: QuotationPreviewCell) => {
        const col = cell.address.charCodeAt(0) - 65;
        return { x: positions[col], width: positions[col + (cell.colSpan ?? 1)] - positions[col] };
    };
    const rows = prepareRows(doc, preview.rows, bounds);
    const heights = rows.map(row => row.height * sheetScale);
    for (const [index, row] of rows.entries()) {
        for (const cell of row.cells) {
            const span = cell.rowSpan ?? 1;
            const minimumHeight = measureCell(doc, cell, bounds(cell).width);
            const availableHeight = heights.slice(index, index + span).reduce((sum, height) => sum + height, 0);
            heights[index + span - 1] += Math.max(0, minimumHeight - availableHeight);
        }
    }

    const header = rows.findIndex(row => row.cells.some(cell => cell.address === "A17"));
    const totals = rows.findIndex(row => row.cells.some(cell => cell.text === "NGÂN SÁCH"));
    const extrasTitle = rows.findIndex(row => row.cells.some(cell => cell.text === "CÁC HẠNG MỤC GIA TĂNG"));
    const experienceTitle = rows.findIndex(row => row.cells.some(cell => cell.text.startsWith("KINH NGHIỆM SẢN XUẤT")));
    const isPackageHeading = (index: number) => index > header && index < totals &&
        rows[index].cells.some(cell => cell.address.startsWith("B") && cell.text) &&
        rows[index].cells.every(cell => !cell.address.startsWith("A") || !cell.text);
    let y = topMargin;
    const drawRow = (index: number) => {
        for (const cell of rows[index].cells) {
            const { x, width } = bounds(cell);
            const height = heights.slice(index, index + (cell.rowSpan ?? 1)).reduce((sum, rowHeight) => sum + rowHeight, 0);
            if (cell.background) doc.rect(x, y, width, height).fill(cell.background);
            const left = x + padding + (cell.indent ?? 0) * 5;
            const contentHeight = measureCell(doc, cell, width);
            const offset = cell.vertical === "top" ? 0 : Math.max(0, height - contentHeight) * (cell.vertical === "bottom" ? 1 : 0.5);
            const top = y + offset;
            if (cell.image) {
                const buffer = Buffer.from(cell.image.src.split(",", 2)[1], "base64");
                const imageSize = imageHeight(cell, width);
                const imageWidth = cell.image.width * imageSize / cell.image.height;
                doc.image(buffer, x + (width - imageWidth) / 2, top, { width: imageWidth, height: imageSize });
            }
            if (cell.text) drawText(doc, cell, left, top + padding + imageHeight(cell, width), width);
        }
        y += heights[index];
    };

    for (let start = 0; start < rows.length;) {
        let end = start + 1;
        if (start === totals || start === extrasTitle) end = Math.min(rows.length, start + 3);
        if (start === header || start === experienceTitle || isPackageHeading(start)) end = Math.min(rows.length, start + 2);
        for (let index = start; index < end; index++) {
            end = Math.max(end, ...rows[index].cells.map(cell => index + (cell.rowSpan ?? 1)));
            if (isPackageHeading(index)) end = Math.max(end, index + 2);
        }
        const groupHeight = heights.slice(start, end).reduce((sum, height) => sum + height, 0);
        if (y > topMargin && y + groupHeight > doc.page.height - topMargin) {
            doc.addPage();
            y = topMargin;
            if (start > header && start < totals) drawRow(header);
            if (start > extrasTitle + 1 && start < experienceTitle - 1) drawRow(extrasTitle + 1);
        }
        for (let index = start; index < end; index++) drawRow(index);
        start = end;
    }
}

export async function exportQuotationPdf(quotation: Quotations, creatorEmail: string, deliverables: string) {
    const preview = await buildQuotationPreview(quotation, creatorEmail, deliverables);
    const fileName = preview.fileName.replace(/\.xlsx$/, ".pdf");
    const buffer = await new Promise<Buffer>((resolve, reject) => {
        const doc = new PDFDocument({ size: pageSize, margin: 0, info: { Title: fileName } });
        const chunks: Buffer[] = [];
        doc.on("data", chunk => chunks.push(chunk));
        doc.once("end", () => resolve(Buffer.concat(chunks)));
        doc.once("error", reject);
        try {
            for (const variant of ["Regular", "Bold", "Italic", "BoldItalic"]) {
                doc.registerFont(variant, path.join(fonts, `Montserrat-${variant}.ttf`));
            }
            drawSheet(doc, preview);
            doc.end();
        } catch (error) {
            doc.destroy();
            reject(error);
        }
    });
    return { fileName, buffer };
}
