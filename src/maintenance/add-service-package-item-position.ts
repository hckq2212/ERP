import "dotenv/config";
import { Client } from "pg";

async function main() {
    const ssl = process.env.DB_SSL === "true"
        ? { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === "true" }
        : false;
    const client = new Client(process.env.DATABASE_URL
        ? { connectionString: process.env.DATABASE_URL, ssl }
        : {
            host: process.env.DB_HOST || "localhost",
            port: Number(process.env.DB_PORT) || 5432,
            user: process.env.DB_USER,
            password: process.env.DB_PASSWORD,
            database: process.env.DB_NAME,
            ssl
        });

    await client.connect();
    try {
        await client.query("BEGIN");
        await client.query(`
            ALTER TABLE public.service_package_items
            ADD COLUMN IF NOT EXISTS position integer NOT NULL DEFAULT 0
        `);
        await client.query(`
            WITH ranked_items AS (
                SELECT id, row_number() OVER (
                    PARTITION BY "packageId"
                    ORDER BY CASE WHEN position > 0 THEN position END NULLS LAST, "createdAt", id
                )::integer AS position
                FROM public.service_package_items
            )
            UPDATE public.service_package_items AS item
            SET position = ranked_items.position
            FROM ranked_items
            WHERE item.id = ranked_items.id AND item.position = 0
        `);
        await client.query("COMMIT");
        console.log("Đã thêm thứ tự dịch vụ trong gói.");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        await client.end();
    }
}

if (require.main === module) main().catch(error => {
    console.error("Không thể thêm thứ tự dịch vụ trong gói:", error.message);
    process.exitCode = 1;
});
