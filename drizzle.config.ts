import { defineConfig } from "drizzle-kit";
import { drizzleTLSUrl } from "./src/lib/db/tls";

const connectionString = process.env.DATABASE_URL;

export default defineConfig({
  schema: "./src/lib/db/schema.ts",
  out: "./src/lib/db/migrations",
  dialect: "postgresql",
  dbCredentials: {
    url: connectionString ? drizzleTLSUrl(connectionString) : connectionString!,
  },
});
