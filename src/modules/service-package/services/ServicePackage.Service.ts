import { EntityManager, FindManyOptions } from "typeorm";
import { AppDataSource } from "../../../data-source";
import { ServicePackages } from "../entities/ServicePackage.entity";
import { ServicePackageItems } from "../entities/ServicePackageItem.entity";
import { RedisService } from "../../../shared/services/Redis.Service";
import { SecurityService } from "../../../shared/services/Security.Service";

const packageWithOrderedItems: FindManyOptions<ServicePackages> = {
    relations: ["items", "items.service"],
    order: { items: { position: "ASC", createdAt: "ASC", id: "ASC" } }
};

export class ServicePackageService {
    private packageRepository = AppDataSource.getRepository(ServicePackages);

    async getAll() {
        return await RedisService.fetchWithCache(`service-packages:${SecurityService.getTenantCachePart()}:ordered:all`, 3600, async () => {
            return await this.packageRepository.find({
                ...packageWithOrderedItems,
                where: SecurityService.withTenant({ isActive: true })
            });
        });
    }

    async getOne(id: string) {
        return await RedisService.fetchWithCache(`service-packages:${SecurityService.getTenantCachePart()}:ordered:detail:${id}`, 3600, async () => {
            const pkg = await this.packageRepository.findOne({
                ...packageWithOrderedItems,
                where: SecurityService.withTenant({ id })
            });
            if (!pkg) throw new Error("Không tìm thấy gói dịch vụ");
            return pkg;
        });
    }

    async create(data: any) {
        const { name, description, items } = data;
        const id = await AppDataSource.transaction(async manager => {
            const packageRepository = manager.getRepository(ServicePackages);
            const pkg = packageRepository.create(SecurityService.withTenant({ name, description }) as Partial<ServicePackages>);
            await packageRepository.save(pkg);
            if (Array.isArray(items)) {
                await this.saveItems(manager, pkg.id, items);
            }
            await this.recalculatePackagePrice(manager, pkg.id);
            return pkg.id;
        });
        await RedisService.deleteCache('service-packages:*all*');
        return await this.getOne(id);
    }

    async update(id: string, data: any) {
        const { name, description, items, isActive } = data;
        await AppDataSource.transaction(async manager => {
            const packageRepository = manager.getRepository(ServicePackages);
            const pkg = await packageRepository.findOne({
                where: SecurityService.withTenant({ id }),
                lock: { mode: "pessimistic_write" }
            });
            if (!pkg) throw new Error("Không tìm thấy gói dịch vụ");

            if (name !== undefined) pkg.name = name;
            if (description !== undefined) pkg.description = description;
            if (isActive !== undefined) pkg.isActive = isActive;
            await packageRepository.save(pkg);

            if (Array.isArray(items)) {
                await manager.getRepository(ServicePackageItems).delete(SecurityService.withTenant({ packageId: id }));
                await this.saveItems(manager, id, items);
            }
            await this.recalculatePackagePrice(manager, id);
        });
        await RedisService.deleteCache('service-packages:*all*');
        await RedisService.deleteCache(`service-packages:*:detail:${id}*`);
        return await this.getOne(id);
    }

    async delete(id: string) {
        const result = await this.packageRepository.update(SecurityService.withTenant({ id }), { isActive: false });
        if (!result.affected) throw new Error("Không tìm thấy gói dịch vụ");

        await RedisService.deleteCache('service-packages:*all*');
        await RedisService.deleteCache(`service-packages:*:detail:${id}*`);
        return { message: "Xóa gói dịch vụ thành công" };
    }

    private async saveItems(
        manager: EntityManager,
        packageId: string,
        items: Pick<ServicePackageItems, "serviceId" | "defaultQuantity">[]
    ) {
        const itemRepository = manager.getRepository(ServicePackageItems);
        const rows = items.map((item, index) => itemRepository.create({
            packageId,
            serviceId: item.serviceId,
            defaultQuantity: item.defaultQuantity || 1,
            position: index + 1,
            ...SecurityService.getTenantWhere()
        } as Partial<ServicePackageItems>));
        await itemRepository.save(rows);
    }

    private async recalculatePackagePrice(manager: EntityManager, packageId: string) {
        const items = await manager.getRepository(ServicePackageItems).find({
            where: SecurityService.withTenant({ packageId }),
            relations: ["service"]
        });
        const totalPrice = items.reduce((sum, item) => {
            const servicePrice = Number(item.service?.costPrice || 0);
            return sum + (servicePrice * (item.defaultQuantity || 1));
        }, 0);
        await manager.getRepository(ServicePackages).update(SecurityService.withTenant({ id: packageId }), { price: totalPrice });
    }
}
