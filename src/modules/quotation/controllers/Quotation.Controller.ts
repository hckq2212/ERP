import { Request, Response } from "express";
import { QuotationPackageQuantityError, QuotationService } from "../services/Quotation.Service";
import { buildQuotationPreview, exportQuotation } from "../services/QuotationExport.Service";
import { exportQuotationPdf } from "../services/QuotationPdf.Service";

export class QuotationController {
    private quotationService = new QuotationService();

    getAll = async (req: Request, res: Response) => {
        try {
            const result = await this.quotationService.getAll();
            res.status(200).json(result);
        } catch (error) {
            res.status(500).json({ message: error.message });
        }
    }

    getOne = async (req: Request, res: Response) => {
        try {
            const result = await this.quotationService.getOne(req.params.id as string);
            res.status(200).json(result);
        } catch (error) {
            res.status(500).json({ message: error.message });
        }
    }

    getExportPreview = async (req: Request, res: Response) => {
        try {
            const data = await this.quotationService.getForExport(req.params.id as string);
            if (!data) return res.status(404).json({ message: "Không tìm thấy báo giá" });
            const preview = await buildQuotationPreview(data.quotation, data.creatorEmail);
            return res.set("Cache-Control", "no-store").json(preview);
        } catch (error) {
            console.error("Quotation preview failed", error);
            return res.status(500).json({ message: "Không thể tạo bản xem trước báo giá" });
        }
    };

    download = async (req: Request, res: Response) => {
        const deliverables = req.body?.deliverables ?? "";
        const format = req.body?.format ?? "xlsx";
        if (format !== "xlsx" && format !== "pdf") {
            return res.status(400).json({ message: "Chỉ hỗ trợ tải báo giá dạng Excel hoặc PDF" });
        }
        if (typeof deliverables !== "string" || deliverables.length > 32767) {
            return res.status(400).json({ message: "DELIVERABBLES phải là văn bản tối đa 32.767 ký tự" });
        }
        try {
            const data = await this.quotationService.getForExport(req.params.id as string);
            if (!data) return res.status(404).json({ message: "Không tìm thấy báo giá" });
            const exportFile = format === "pdf" ? exportQuotationPdf : exportQuotation;
            const file = await exportFile(data.quotation, data.creatorEmail, deliverables.replace(/\r\n?/g, "\n"));
            const contentType = format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
            return res.set("Cache-Control", "no-store").attachment(file.fileName).type(contentType).send(file.buffer);
        } catch (error) {
            console.error("Quotation export failed", error);
            return res.status(500).json({ message: "Không thể xuất file báo giá" });
        }
    };

    getByOpportunity = async (req: Request, res: Response) => {
        try {
            const result = await this.quotationService.getByOpportunity(req.params.opportunityId as string);
            res.status(200).json(result);
        } catch (error) {
            res.status(500).json({ message: error.message });
        }
    }

    create = async (req: Request, res: Response) => {
        try {
            const result = await this.quotationService.create(req.body, (req as any).user);
            res.status(201).json(result);
        } catch (error) {
            res.status(error instanceof QuotationPackageQuantityError ? 400 : 500).json({ message: error.message });
        }
    }

    update = async (req: Request, res: Response) => {
        try {
            const result = await this.quotationService.update(req.params.id as string, req.body, (req as any).user);
            res.status(200).json(result);
        } catch (error) {
            res.status(error instanceof QuotationPackageQuantityError ? 400 : 500).json({ message: error.message });
        }
    }

    approve = async (req: Request, res: Response) => {
        try {
            const result = await this.quotationService.approve(req.params.id as string, (req as any).user);
            res.status(200).json(result);
        } catch (error) {
            res.status(500).json({ message: error.message });
        }
    }

    reject = async (req: Request, res: Response) => {
        try {
            const id = req.params.id as string;
            const description = req.body.description as string;
            const userInfo = (req as any).user;
            const result = await this.quotationService.reject(id, description, userInfo);
            res.status(200).json(result);
        } catch (error: any) {
            res.status(error.statusCode || 500).json({ message: error.message });
        }
    }

    delete = async (req: Request, res: Response) => {
        try {
            const userInfo = (req as any).user;
            const result = await this.quotationService.delete(req.params.id as string, userInfo);
            res.status(200).json(result);
        } catch (error: any) {
            res.status(error.statusCode || 500).json({ message: error.message });
        }
    }

    createAddendum = async (req: Request, res: Response) => {
        try {
            const result = await this.quotationService.createAddendumQuotation(req.body, (req as any).user);
            res.status(201).json(result);
        } catch (error) {
            res.status(500).json({ message: error.message });
        }
    }
}
