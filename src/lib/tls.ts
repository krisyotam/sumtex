import tls, { type ConnectionOptions } from "node:tls";

// Hybrid key exchange protects confidentiality, not certificate signatures.
export function pqTLSOptions(): ConnectionOptions {
  const options: ConnectionOptions = {
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    ecdhCurve: "X25519MLKEM768",
    rejectUnauthorized: true,
  };
  try {
    tls.createSecureContext(options);
  } catch {
    throw new Error(
      "TLS 1.3 with X25519MLKEM768 requires a PQ-capable Node.js/OpenSSL runtime"
    );
  }
  return options;
}
