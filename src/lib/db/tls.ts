import tls from "node:tls";
import postgres from "postgres";
import { pqTLSOptions } from "../tls";

export function postgresTLSOptions(url: string) {
  // Postgres.js is lazy. Read its native URL/environment parsing without
  // opening a connection; preserve deliberately selected Unix socket behavior.
  const options = postgres(url, { max: 0 }).options;
  return options.path ? options.ssl : pqTLSOptions();
}

// Drizzle's URL branch discards sibling SSL options. Its locked Postgres.js
// adapter uses Node's TLS defaults, so set these in the CLI process itself.
export function drizzleTLSUrl(url: string): string {
  if (!url) throw new Error("DATABASE_URL is not set");
  if (postgres(url, { max: 0 }).options.path) return url;
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new Error("Drizzle requires TLS certificate verification");
  }
  pqTLSOptions();
  tls.DEFAULT_MIN_VERSION = "TLSv1.3";
  tls.DEFAULT_MAX_VERSION = "TLSv1.3";
  tls.DEFAULT_ECDH_CURVE = "X25519MLKEM768";

  // Append the enforced mode without decoding/rebuilding credentials, multiple
  // hosts, socket paths or startup parameters. Postgres.js uses the last value.
  const hash = url.indexOf("#");
  const base = hash < 0 ? url : url.slice(0, hash);
  const fragment = hash < 0 ? "" : url.slice(hash);
  return `${base}${base.includes("?") ? "&" : "?"}sslmode=verify-full${fragment}`;
}
