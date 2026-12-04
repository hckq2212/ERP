import ExcelJS from "exceljs";
import JSZip from "jszip";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Quotations } from "../entities/Quotation.entity";
import { asFiniteNumber, DEFAULT_VAT_RATE } from "../../../shared/helpers/PricingTax.helper";

const templatePath = path.resolve(__dirname, "../../../../assets/templates/quotation-getvini.xlsx");
const itemStart = 18;
const totalStart = 24;
const lastTemplateRow = 47;
const columnCount = 8;
const currencyFormat = '#,##0" VND"';
const dateFormat = new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Bangkok", day: "2-digit", month: "2-digit", year: "numeric"
});
const moneyFormat = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 });

type ExportItem = { kind: "package"; name: string } | {
    kind: "service"; name: string; description: string; unit: string; quantity: number; unitPrice: number;
};

// These properties are supplied at runtime by the template reader in ExcelJS 3.
type TemplateModel = ExcelJS.WorksheetModel & { merges: string[] };
type TemplateImageRange = { tl: ExcelJS.Anchor; br?: ExcelJS.Anchor; ext: { width: number; height: number } };

function formatDate(date: Date | string | undefined) {
    if (!date) return "";
    const parsed = new Date(date);
    return Number.isNaN(parsed.getTime()) ? "" : dateFormat.format(parsed);
}

function getItems(details: Quotations["details"]): ExportItem[] {
    const groups = new Map<string, ExportItem[]>();
    const sections: ExportItem[][] = [];

    for (const detail of details ?? []) {
        const service: ExportItem = {
            kind: "service",
            name: detail.name || detail.service?.name || detail.job?.name || "Dịch vụ",
            description: detail.service?.description || "",
            unit: detail.service?.unit || detail.job?.unit || "",
            quantity: asFiniteNumber(detail.quantity ?? 1, 1),
            unitPrice: asFiniteNumber(detail.sellingPrice)
        };
        const packageName = detail.packageName?.trim();
        if (!packageName || packageName === "STANDALONE") {
            sections.push([service]);
            continue;
        }

        const key = detail.packageKey || detail.servicePackageId || packageName;
        let group = groups.get(key);
        if (!group) {
            group = [{ kind: "package", name: packageName.toLocaleUpperCase("vi-VN") }];
            groups.set(key, group);
            sections.push(group);
        }
        group.push(service);
    }
    return sections.flat();
}

function setWrappedText(cell: ExcelJS.Cell, text: string, approximateLineLength: number) {
    cell.value = text;
    cell.alignment = { ...cell.alignment, wrapText: true };
    const lines = text.split("\n").reduce((count, line) => count + Math.max(1, Math.ceil(line.length / approximateLineLength)), 0);
    const row = cell.worksheet.getRow(Number(cell.row));
    const lineHeight = (cell.font?.size ?? 10) + 4;
    row.height = Math.min(409, Math.max(row.height ?? 15.75, lines * lineHeight + 4));
}

function expandItemArea(sheet: ExcelJS.Worksheet, extra: number) {
    if (!extra) return;

    const merges = (sheet.model as TemplateModel).merges.filter(range => Number(range.match(/\d+/)?.[0]) >= totalStart);
    const footer = Array.from({ length: lastTemplateRow - totalStart + 1 }, (_, index) => {
        const row = sheet.getRow(totalStart + index);
        return {
            height: row.height,
            cells: Array.from({ length: columnCount }, (_, col) => ({ ...row.getCell(col + 1).style }))
        };
    });
    for (const range of merges) sheet.unMergeCells(range);
    sheet.spliceRows(totalStart, 0, ...Array.from({ length: extra }, () => []));
    for (const range of merges) sheet.mergeCells(range.replace(/\d+/g, value => String(Number(value) + extra)));
    footer.forEach(({ height, cells }, index) => {
        const row = sheet.getRow(totalStart + extra + index);
        row.height = height;
        cells.forEach((style, col) => { row.getCell(col + 1).style = style; });
    });

    for (const { range } of sheet.getImages()) {
        const { tl, br } = range as unknown as TemplateImageRange;
        const anchors = [tl, br];
        for (const anchor of anchors) {
            if (anchor && anchor.nativeRow >= totalStart - 1) anchor.nativeRow += extra;
        }
    }
}

function getExecutionTime(opportunity: Quotations["opportunity"]) {
    const start = formatDate(opportunity?.startDate);
    const end = formatDate(opportunity?.endDate);
    if (start && end) return `${start} – ${end}`;
    if (opportunity?.durationMonths > 0) return `${opportunity.durationMonths} tháng`;
    return start || end;
}

async function buildWorkbook(quotation: Quotations, creatorEmail: string, deliverables: string) {
    const template = await readFile(templatePath);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(template as unknown as ExcelJS.Buffer);
    const sheet = workbook.worksheets[0];
    const opportunity = quotation.opportunity;
    const creator = opportunity?.createdBy;
    const contact = [opportunity?.customer, { name: opportunity?.leadName, phone: opportunity?.leadPhone }, opportunity?.referralPartner]
        .find(entry => entry?.name?.trim());
    const brand = (opportunity?.name ?? "").split("_").slice(1, -1).join("_").trim();
    const info = [opportunity?.name, contact?.name, brand, contact?.phone, deliverables, getExecutionTime(opportunity)];
    info.forEach((value, index) => setWrappedText(sheet.getCell(`D${6 + index}`), value ?? "", 112));
    const owner = [creator?.fullName, creator?.phoneNumber, creatorEmail, formatDate(quotation.createdAt)];
    owner.forEach((value, index) => setWrappedText(sheet.getCell(`H${13 + index}`), value ?? "", 36));

    const items = getItems(quotation.details);
    const extra = Math.max(0, items.length - (totalStart - itemStart));
    const packageStyle = sheet.getCell("B18").style;
    const itemStyles = Array.from({ length: columnCount }, (_, col) => sheet.getRow(itemStart).getCell(col + 1).style);
    expandItemArea(sheet, extra);

    let serial = 0;
    for (let index = 0; index < totalStart + extra - itemStart; index++) {
        const row = sheet.getRow(itemStart + index);
        const item = items[index];
        for (let col = 1; col <= columnCount; col++) {
            const cell = row.getCell(col);
            cell.value = null;
            cell.style = { ...itemStyles[col - 1] };
            cell.font = { ...cell.font, name: "Montserrat", size: col === 7 ? 12 : 10, bold: col === 7, italic: col === 7 };
        }
        if (!item) continue;
        if (item.kind === "package") {
            const cell = row.getCell(2);
            cell.style = { ...packageStyle };
            setWrappedText(cell, item.name, 30);
            continue;
        }
        row.getCell(1).value = ++serial;
        setWrappedText(row.getCell(2), item.name, 35);
        setWrappedText(row.getCell(3), item.description, 48);
        setWrappedText(row.getCell(4), item.unit, 14);
        row.getCell(5).value = item.quantity;
        row.getCell(6).value = item.unitPrice;
        row.getCell(7).value = item.quantity * item.unitPrice;
        row.getCell(6).numFmt = currencyFormat;
        row.getCell(7).numFmt = currencyFormat;
    }

    const totalsRow = totalStart + extra;
    const vatRate = asFiniteNumber(quotation.vatRate ?? DEFAULT_VAT_RATE, DEFAULT_VAT_RATE);
    const totals = [quotation.totalAmount, quotation.vatAmount, quotation.totalWithVat];
    totals.forEach((amount, index) => { sheet.getCell(`G${totalsRow + index}`).value = asFiniteNumber(amount); });
    sheet.getCell(`A${totalsRow + 1}`).value = `VAT (${vatRate}%)`;
    const note = sheet.getCell(`A${totalsRow + 3}`);
    const noteValue = note.value as ExcelJS.CellRichTextValue;
    note.value = { richText: noteValue.richText.map(run => ({ ...run, text: run.text.replace("VAT (8%)", `VAT (${vatRate}%)`) })) };

    const fileCode = (opportunity?.opportunityCode || quotation.id).replace(/[^a-zA-Z0-9_-]/g, "-");
    return { workbook, sheet, template, lastRow: lastTemplateRow + extra, fileName: `bao-gia-${fileCode}-v${quotation.version}.xlsx` };
}

function previewFont(font: Partial<ExcelJS.Font> | undefined, themeColors: string[]) {
    return { size: font?.size, bold: font?.bold, italic: font?.italic, color: displayColor(font?.color, themeColors) };
}

export type QuotationPreviewCell = {
    address: string;
    rowSpan?: number;
    colSpan?: number;
    image?: { src: string; width: number; height: number };
    richText?: { text: string; font: ReturnType<typeof previewFont> }[];
    text: string;
    font: ReturnType<typeof previewFont>;
    background?: string;
    horizontal?: string;
    vertical?: string;
    indent?: number;
};

function displayColor(color: Partial<ExcelJS.Color> | undefined, themeColors: string[]) {
    if (color?.argb) return `#${color.argb.slice(-6)}`;
    if (themeColors[color?.theme]) return themeColors[color.theme];
    if (color?.theme === 0) return "#ffffff";
    if (color?.theme === 1) return "#000000";
}

export async function buildQuotationPreview(quotation: Quotations, creatorEmail: string, deliverables = "") {
    const { workbook, sheet, lastRow, fileName } = await buildWorkbook(quotation, creatorEmail, deliverables);
    const [theme = ""] = Object.values(workbook.model.themes ?? {});
    const themeColors = ["lt1", "dk1", "lt2", "dk2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"].map(name => {
        const block = theme.match(new RegExp(`<a:${name}>([\\s\\S]*?)</a:${name}>`))?.[1];
        const rgb = block?.match(/(?:srgbClr val|lastClr)="([0-9a-f]{6})"/i)?.[1];
        return rgb ? `#${rgb}` : undefined;
    });
    const merges = new Map((sheet.model as TemplateModel).merges.map(range => {
        const [, firstCol, firstRow, lastCol, endRow] = /^([A-H])(\d+):([A-H])(\d+)$/.exec(range);
        return [`${firstCol}${firstRow}`, { rowSpan: Number(endRow) - Number(firstRow) + 1, colSpan: lastCol.charCodeAt(0) - firstCol.charCodeAt(0) + 1 }];
    }));
    const images = new Map(sheet.getImages().map(({ imageId, range }) => {
        const { tl, ext } = range as unknown as TemplateImageRange;
        const image = workbook.getImage(Number(imageId));
        const address = sheet.getCell(Math.floor(tl.row) + 1, Math.floor(tl.col) + 1).address;
        const mime = image.extension === "png" ? "image/png" : "image/jpeg";
        return [address, { src: `data:${mime};base64,${Buffer.from(image.buffer as unknown as Uint8Array).toString("base64")}`, ...ext }];
    }));
    const rows = Array.from({ length: lastRow }, (_, index) => {
        const row = sheet.getRow(index + 1);
        const cells: QuotationPreviewCell[] = [];
        for (let col = 1; col <= columnCount; col++) {
            const cell = row.getCell(col);
            if (cell.master.address !== cell.address) continue;
            const value = cell.value;
            const richText = value && typeof value === "object" && "richText" in value
                ? value.richText.map(run => ({ text: run.text, font: previewFont(run.font, themeColors) }))
                : undefined;
            const fill = cell.fill;
            cells.push({
                address: cell.address, ...merges.get(cell.address), image: images.get(cell.address), richText,
                text: typeof value === "number" && cell.numFmt?.includes("VND") ? `${moneyFormat.format(value)} VND` : cell.text,
                font: previewFont(cell.font, themeColors), background: fill?.type === "pattern" && fill.pattern === "solid" ? displayColor(fill.fgColor, themeColors) : undefined,
                horizontal: cell.alignment?.horizontal || (typeof value === "number" ? "right" : undefined),
                vertical: cell.alignment?.vertical,
                indent: cell.alignment?.indent
            });
        }
        return { height: row.height || sheet.properties.defaultRowHeight, cells };
    });
    return { fileName, widths: sheet.columns.slice(0, columnCount).map(column => column.width), rows };
}

export async function exportQuotation(quotation: Quotations, creatorEmail: string, deliverables: string) {
    const { workbook, template, fileName } = await buildWorkbook(quotation, creatorEmail, deliverables);

    // ExcelJS 3 writes pageSetUpPr before outlinePr, which Excel rejects, and drops the custom paper size.
    const sheetEntry = "xl/worksheets/sheet1.xml";
    const original = await JSZip.loadAsync(template);
    const archived = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
    const originalSheet = await original.file(sheetEntry).async("string");
    let outputSheet = await archived.file(sheetEntry).async("string");
    for (const templateElement of [/<sheetPr\b[^>]*>[\s\S]*?<\/sheetPr>/, /<pageSetup\b[^>]*\/>/]) {
        const element = originalSheet.match(templateElement)?.[0];
        if (element) outputSheet = outputSheet.replace(templateElement, () => element);
    }
    archived.file(sheetEntry, outputSheet);
    return { fileName, buffer: await archived.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }) };
}
