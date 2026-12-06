import "server-only";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import { postgresTLSOptions } from "./tls";

const connectionString = process.env.DATABASE_URL!;

const client = postgres(connectionString, { ssl: postgresTLSOptions(connectionString) });

export const db = drizzle(client, { schema });
