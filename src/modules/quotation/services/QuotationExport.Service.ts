import ExcelJS from "exceljs";
import JSZip from "jszip";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Quotations } from "../entities/Quotation.entity";
import { asFiniteNumber, DEFAULT_VAT_RATE } from "../../../shared/helpers/PricingTax.helper";

const templatePath = path.resolve(__dirname, "../../../../assets/templates/quotation-getvini.xlsx");
const itemStart = 18;
const totalStart = 24;
const lastTemplateRow = 48;
const columnCount = 8;
const dateFormat = new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Bangkok", day: "2-digit", month: "2-digit", year: "numeric"
});
const moneyFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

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

const columns = "ABCDEFGH";
const sheetEntry = "xl/worksheets/sheet1.xml";
const stylesEntry = "xl/styles.xml";
const stringsEntry = "xl/sharedStrings.xml";
const drawingEntry = "xl/drawings/drawing1.xml";
const cellPattern = /<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g;
const referenceContentWidth = 1045;
const drawingLayouts = [
    { left: 39.5, width: 105.33, height: 41.13 },
    { left: 884.15, width: 117.04, height: 117.43 },
    { left: 149.39, width: 746.22, height: 167.97 }
];

function layoutDrawings(drawing: string, columnWidths: number[], extra: number) {
    const pixelsPerPoint = columnWidths.reduce((sum, width) => sum + width, 0) / referenceContentWidth;
    const toEmu = (points: number) => Math.round(points * pixelsPerPoint * 9525);
    let imageIndex = 0;
    return drawing.replace(/<xdr:oneCellAnchor\b[^>]*>[\s\S]*?<\/xdr:oneCellAnchor>/g, anchor => {
        const position = drawingLayouts[imageIndex++];
        let offset = position.left * pixelsPerPoint;
        let column = 0;
        while (offset >= columnWidths[column]) offset -= columnWidths[column++];
        return anchor
            .replace(/<xdr:col>\d+<\/xdr:col>/, `<xdr:col>${column}</xdr:col>`)
            .replace(/<xdr:colOff>\d+<\/xdr:colOff>/, `<xdr:colOff>${Math.round(offset * 9525)}</xdr:colOff>`)
            .replace(/(<xdr:row>)(\d+)(<\/xdr:row>)/, (_, open, row, close) =>
                `${open}${Number(row) >= totalStart - 1 ? Number(row) + extra : row}${close}`)
            .replace(/<xdr:ext\b[^>]*\/>/, `<xdr:ext cx="${toEmu(position.width)}" cy="${toEmu(position.height)}"/>`);
    });
}

function escapeCellText(value: string) {
    return value
        .replace(/_x[\da-f]{4}_/gi, match => `_x005F_${match.slice(1)}`)
        .replace(/[\u0000-\u0008\u000B-\u000C\u000E-\u001F\uFFFE\uFFFF]/g, char =>
            `_x${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}_`)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/\r/g, "&#13;");
}

function cellXml(address: string, style: number, value?: string | number) {
    const attributes = `r="${address}" s="${style}"`;
    if (typeof value === "number") return `<c ${attributes}><v>${value}</v></c>`;
    if (!value) return `<c ${attributes}/>`;
    return `<c ${attributes} t="inlineStr"><is><t xml:space="preserve">${escapeCellText(value)}</t></is></c>`;
}

function fitHeight(text: string, lineCapacity: number, fontSize: number, minimum: number) {
    let lines = 0;
    for (const paragraph of text.split(/\r\n?|\n/)) {
        let width = 0;
        lines++;
        for (const word of paragraph.trim().split(/\s+/)) {
            const length = Array.from(word.normalize("NFC")).length;
            if (width && width + 1 + length > lineCapacity) {
                lines++;
                width = 0;
            }
            lines += Math.max(0, Math.ceil(length / lineCapacity) - 1);
            width = width ? width + 1 + length : length % lineCapacity || Math.min(length, lineCapacity);
        }
    }
    return Math.min(409, Math.max(minimum, lines * (fontSize + 3) + 2));
}

function withRowHeight(row: string, height: number) {
    return row.replace(/^<row\b[^>]*>/, start =>
        `${start.replace(/ (?:ht|customHeight)="[^"]*"/g, "").slice(0, -1)} ht="${height}" customHeight="1">`);
}

function shiftRow(row: string, offset: number) {
    return row.replace(/(<(?:row|c)\b[^>]*?\br="[A-Z]*)(\d+)"/g,
        (_, prefix, index) => `${prefix}${Number(index) + offset}"`);
}

function getExecutionTime(opportunity: Quotations["opportunity"]) {
    const start = formatDate(opportunity?.startDate);
    const end = formatDate(opportunity?.endDate);
    if (start && end) return `${start} – ${end}`;
    if (opportunity?.durationMonths > 0) return `${opportunity.durationMonths} tháng`;
    return start || end;
}

async function buildWorkbook(quotation: Quotations, creatorEmail: string, deliverables: string) {
    // Patch the template's records in place. Loading and reserializing it with ExcelJS 3
    // changes alignment flags, named styles and print settings outside the populated cells.
    const archive = await JSZip.loadAsync(await readFile(templatePath));
    const [sheet, styles, strings, drawing] = await Promise.all(
        [sheetEntry, stylesEntry, stringsEntry, drawingEntry].map(entry => archive.file(entry).async("string"))
    );
    const rows = new Map(Array.from(sheet.matchAll(/<row\b[^>]*?\br="(\d+)"[^>]*?(?:\/>|>[\s\S]*?<\/row>)/g),
        ([row, index]) => [Number(index), row]));
    const defaultHeight = Number(sheet.match(/\bdefaultRowHeight="([\d.]+)"/)?.[1] ?? 15.75);

    const templateCell = (address: string) =>
        rows.get(Number(address.slice(1))).match(cellPattern).find(cell => cell.startsWith(`<c r="${address}"`));
    const styleOf = (address: string) => Number(templateCell(address).match(/\bs="(\d+)"/)?.[1] ?? 0);
    const originalXfs = styles.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/)[1];
    const xfs = originalXfs.match(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g);
    const addStyle = (address: string, update: (style: string) => string) => xfs.push(update(xfs[styleOf(address)])) - 1;
    const wrap = (style: string) => style.replace(/<alignment(?=\s|\/>)/, '<alignment wrapText="1"');
    const currencyFormatId = xfs[styleOf("G24")].match(/\bnumFmtId="(\d+)"/)[1];
    const money = (style: string) => style
        .replace(/ numFmtId="\d+"/, ` numFmtId="${currencyFormatId}" applyNumberFormat="1"`)
        .replace(/(<alignment\b[^>]*?\bhorizontal=")[^"]+/, '$1right');

    const introStyle = addStyle("D6", wrap);
    const ownerStyle = addStyle("H13", wrap);
    const descriptionStyle = styleOf("D18");
    const serialStyle = styleOf("A19");
    const packageStyle = styleOf("B18");
    const unitPriceStyle = addStyle("F18", money);
    const amountStyle = addStyle("G18", money);

    const replaceCell = (address: string, value: string | number, style = styleOf(address)) => {
        const index = Number(address.slice(1));
        rows.set(index, rows.get(index).replace(templateCell(address), () => cellXml(address, style, value)));
    };

    const opportunity = quotation.opportunity;
    const creator = opportunity?.createdBy;
    const contact = [opportunity?.customer, { name: opportunity?.leadName, phone: opportunity?.leadPhone }, opportunity?.referralPartner]
        .find(entry => entry?.name?.trim());
    const brand = (opportunity?.name ?? "").split("_").slice(1, -1).join("_").trim();
    const info = [opportunity?.name, contact?.name, brand, contact?.phone, deliverables, getExecutionTime(opportunity)];
    const owner = [creator?.fullName, creator?.phoneNumber, creatorEmail, formatDate(quotation.createdAt)];

    const writeHeader = (values: (string | undefined)[], column: string, start: number, capacity: number, style: number) => {
        values.forEach((value, index) => {
            const row = start + index;
            replaceCell(`${column}${row}`, value ?? "", style);
            const originalHeight = Number(rows.get(row).match(/\bht="([\d.]+)"/)?.[1] ?? defaultHeight);
            const height = fitHeight(value ?? "", capacity, 12, originalHeight);
            if (height > originalHeight) rows.set(row, withRowHeight(rows.get(row), height));
        });
    };
    writeHeader(info, "D", 6, 135, introStyle);
    writeHeader(owner, "H", 13, 48, ownerStyle);

    const items = getItems(quotation.details);
    const extra = Math.max(0, items.length - (totalStart - itemStart));
    let serial = 0;
    const lineRows = Array.from({ length: Math.max(totalStart - itemStart, items.length) }, (_, index) => {
        const row = itemStart + index;
        const item = items[index];
        if (!item) return shiftRow(rows.get(19), row - 19);
        if (item.kind === "package") {
            const cells = cellXml(`B${row}`, packageStyle, item.name);
            const height = fitHeight(item.name, 38, 12, defaultHeight);
            return withRowHeight(`<row r="${row}">${cells}</row>`, height);
        }
        const values = [++serial, item.name, item.description, item.unit, item.quantity, item.unitPrice, item.quantity * item.unitPrice];
        const styles = [serialStyle, descriptionStyle, descriptionStyle, descriptionStyle, descriptionStyle, unitPriceStyle, amountStyle];
        const cells = values.map((value, col) => cellXml(`${columns[col]}${row}`, styles[col], value)).join("");
        const height = Math.max(fitHeight(item.name, 38, 12, defaultHeight),
            fitHeight(item.description, 52, 12, defaultHeight), fitHeight(item.unit, 14, 12, defaultHeight));
        return withRowHeight(`<row r="${row}">${cells}</row>`, height);
    });

    const vatRate = asFiniteNumber(quotation.vatRate ?? DEFAULT_VAT_RATE, DEFAULT_VAT_RATE);
    const totals = [quotation.totalAmount, quotation.vatAmount, quotation.totalWithVat];
    totals.forEach((amount, index) => replaceCell(`G${totalStart + index}`, asFiniteNumber(amount)));
    replaceCell(`A${totalStart + 1}`, `VAT (${vatRate}%)`);
    const noteRow = totalStart + 3;
    const noteIndex = Number(templateCell(`A${noteRow}`).match(/<v>(\d+)<\/v>/)[1]);
    let stringIndex = 0;
    const updatedStrings = strings.replace(/<si\b[^>]*>[\s\S]*?<\/si>/g, entry => {
        if (stringIndex++ !== noteIndex) return entry;
        const updatedNote = entry.replace(/VAT \(8%\)/g, `VAT (${vatRate}%)`);
        const noteText = Array.from(updatedNote.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g), ([, text]) => text).join("");
        rows.set(noteRow, withRowHeight(rows.get(noteRow), fitHeight(noteText, 240, 10, defaultHeight)));
        return updatedNote;
    });
    const firstRows = [...rows].filter(([index]) => index < itemStart).map(([, row]) => row);
    const remainingRows = [...rows].filter(([index]) => index >= totalStart).map(([, row]) => shiftRow(row, extra));
    const updatedSheet = sheet
        .replace(/(<sheetData\b[^>]*>)[\s\S]*?(<\/sheetData>)/,
            (_, open, close) => open + firstRows.concat(lineRows, remainingRows).join("") + close)
        .replace(/(<mergeCell\b[^>]*?\bref=")([^"]+)"/g, (_, prefix, range) =>
            prefix + range.replace(/\d+/g, index => String(Number(index) >= totalStart ? Number(index) + extra : index)) + '"');
    const sharedStringCount = (updatedSheet.match(/<c\b[^>]*\bt="s"/g) ?? []).length;
    archive.file(sheetEntry, updatedSheet);
    archive.file(stylesEntry, styles.replace(/<cellXfs\b[^>]*>[\s\S]*?<\/cellXfs>/,
        () => `<cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs>`));
    archive.file(stringsEntry, updatedStrings.replace(/(<sst\b[^>]*?\bcount=")\d+/, (_, prefix) => prefix + sharedStringCount));
    const columnWidths = Array.from(sheet.matchAll(/<col\s[^>]*>/g)).flatMap(([column]) => {
        const [, first] = column.match(/\bmin="(\d+)"/);
        const [, last] = column.match(/\bmax="(\d+)"/);
        const [, width] = column.match(/\bwidth="([\d.]+)"/);
        return Array.from({ length: Number(last) - Number(first) + 1 }, () => Math.round(Number(width) * 7 + 5));
    });
    archive.file(drawingEntry, layoutDrawings(drawing, columnWidths, extra));

    const fileCode = (opportunity?.opportunityCode || quotation.id).replace(/[^a-zA-Z0-9_-]/g, "-");
    const buffer = await archive.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    return { buffer, lastRow: lastTemplateRow + extra, fileName: `bao-gia-${fileCode}-v${quotation.version}.xlsx` };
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
    const { buffer, lastRow, fileName } = await buildWorkbook(quotation, creatorEmail, deliverables);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
    const sheet = workbook.worksheets[0];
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
        const address = sheet.getCell(tl.nativeRow + 1, tl.nativeCol + 1).master.address;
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
    const { buffer, fileName } = await buildWorkbook(quotation, creatorEmail, deliverables);
    return { buffer, fileName };
}
