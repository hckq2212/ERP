import PDFDocument from "pdfkit";
import path from "node:path";
import { Quotations } from "../entities/Quotation.entity";
import { buildQuotationPreview, QuotationPreviewCell } from "./QuotationExport.Service";

type Preview = Awaited<ReturnType<typeof buildQuotationPreview>>;
type PdfRow = Preview["rows"][number] & { sourceIndex: number };
type Bounds = { x: number; width: number };

const fonts = path.resolve(__dirname, "../../../../assets/fonts");
const margin = 24;
const padding = 4;
const defaultColor = "#004552";
const maxTextHeight = 200;

function applyFont(doc: PDFKit.PDFDocument, cell: QuotationPreviewCell, width: number) {
    const font = cell.font.size ? cell.font : cell.richText?.[0]?.font ?? cell.font;
    const templateSize = /^[A-H]17$/.test(cell.address) || cell.address === "G2" ? 10 : (font.size ?? 10) * 0.82;
    const fontSize = Math.max(8, Math.min(17, templateSize));
    doc.font(font.bold ? "QuotationBold" : "QuotationRegular")
        .fontSize(fontSize)
        .fillColor(font.color ?? defaultColor);
    if (cell.text && (cell.address === "H15" || /^[\d.,-]+ VND$/.test(cell.text))) {
        const ratio = textOptions(cell, width).width / doc.widthOfString(cell.text);
        if (ratio < 1) doc.fontSize(Math.max(7, fontSize * ratio * 0.99));
    }
}

function textOptions(cell: QuotationPreviewCell, width: number): PDFKit.Mixins.TextOptions {
    const align = cell.horizontal === "centerContinuous" ? "center" : cell.horizontal;
    return {
        width: Math.max(1, width - 2 * padding - (cell.indent ?? 0) * 5),
        align: align === "left" || align === "center" || align === "right" || align === "justify" ? align : "left"
    };
}

function measureCell(doc: PDFKit.PDFDocument, cell: QuotationPreviewCell, width: number) {
    applyFont(doc, cell, width);
    const textHeight = cell.text ? doc.heightOfString(cell.text, textOptions(cell, width)) : 0;
    return textHeight + imageHeight(cell, width) + 2 * padding;
}

function imageHeight(cell: QuotationPreviewCell, width: number) {
    if (!cell.image) return 0;
    const scale = cell.colSpan === 8 ? 3.5 : cell.address === "A2" ? 1.2 : 0.75;
    return cell.image.height * Math.min(scale, (width - 2 * padding) / cell.image.width);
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
            cells: row.cells.map((cell, column) => ({ ...cell, text: parts[column][index] ?? "", image: index === 0 ? cell.image : undefined }))
        }));
    });
}

function drawSheet(doc: PDFKit.PDFDocument, preview: Preview) {
    const contentWidth = doc.page.width - margin * 2;
    // Give the narrow headers and service description room on a landscape A4 page.
    const columnWidth = preview.widths.map((width, index) => width + [6, 3, 10, 1, 6, 1, -9, -10][index]);
    const totalWidth = columnWidth.reduce((sum, width) => sum + width, 0);
    const positions = columnWidth.reduce((edges, width) => [...edges, edges[edges.length - 1] + contentWidth * width / totalWidth], [margin]);
    const bounds = (cell: QuotationPreviewCell) => {
        const col = cell.address.charCodeAt(0) - 65;
        return { x: positions[col], width: positions[col + (cell.colSpan ?? 1)] - positions[col] };
    };
    const rows = prepareRows(doc, preview.rows, bounds);
    const heights = rows.map(row => Math.min(35, Math.max(8, row.height * 0.46)));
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
    let y = margin;
    const drawRow = (index: number) => {
        for (const cell of rows[index].cells) {
            const { x, width } = bounds(cell);
            const height = heights.slice(index, index + (cell.rowSpan ?? 1)).reduce((sum, rowHeight) => sum + rowHeight, 0);
            if (cell.background) doc.rect(x, y, width, height).fill(cell.background);
            doc.lineWidth(0.25).rect(x, y, width, height).stroke("#d8e0e1");
            const left = x + padding + (cell.indent ?? 0) * 5;
            const contentHeight = measureCell(doc, cell, width);
            const offset = cell.vertical === "top" ? 0 : Math.max(0, height - contentHeight) * (cell.vertical === "bottom" ? 1 : 0.5);
            let top = y + padding + offset;
            if (cell.image) {
                const buffer = Buffer.from(cell.image.src.split(",", 2)[1], "base64");
                const height = imageHeight(cell, width);
                doc.image(buffer, left, top, { width: cell.image.width * height / cell.image.height, height });
                top += height;
            }
            if (cell.text) doc.text(cell.text, left, top, { ...textOptions(cell, width), height: y + height - top });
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
        if (y > margin && y + groupHeight > doc.page.height - margin) {
            doc.addPage();
            y = margin;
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
        const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 0, info: { Title: fileName } });
        const chunks: Buffer[] = [];
        doc.on("data", chunk => chunks.push(chunk));
        doc.once("end", () => resolve(Buffer.concat(chunks)));
        doc.once("error", reject);
        try {
            doc.registerFont("QuotationRegular", path.join(fonts, "DejaVuSans.ttf"));
            doc.registerFont("QuotationBold", path.join(fonts, "DejaVuSans-Bold.ttf"));
            drawSheet(doc, preview);
            doc.end();
        } catch (error) {
            doc.destroy();
            reject(error);
        }
    });
    return { fileName, buffer };
}
