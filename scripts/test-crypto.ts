import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import net from "node:net";
import tls from "node:tls";
import { Duplex } from "node:stream";
import { test } from "node:test";
import postgres from "postgres";
import { Agent, MockAgent, type Dispatcher } from "undici";
import { pqTLSOptions } from "../src/lib/tls";
import { pqFetch } from "../src/lib/ai/transport";
import { getProvider } from "../src/lib/ai/providers";
import { drizzleTLSUrl, postgresTLSOptions } from "../src/lib/db/tls";

// Undici fetch supplies an async body stream. Materialize it only in the
// in-memory fixture so MockPool can match the actual serialized request bytes.
function mockDispatch(mock: MockAgent, options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
  void (async () => {
    const parts: Buffer[] = [];
    if (options.body && typeof options.body !== "string" && Symbol.asyncIterator in options.body) {
      for await (const part of options.body) parts.push(Buffer.from(part));
      return mock.get(String(options.origin)).dispatch({ ...options, body: Buffer.concat(parts).toString() }, handler);
    }
    return mock.get(String(options.origin)).dispatch(options, handler);
  })().catch((error) => handler.onResponseError?.(undefined as unknown as Dispatcher.DispatchController, error));
  return true;
}

test("unsupported hybrid runtimes fail before transport construction", (t) => {
  t.mock.method(tls, "createSecureContext", () => {
    throw new Error("unsupported fixture runtime");
  });
  assert.throws(pqTLSOptions, /PQ-capable Node.js\/OpenSSL runtime/);
});

test("AI TLS options reach the real Undici connector without a weaker retry", async (t) => {
  const calls: tls.ConnectionOptions[] = [];
  t.mock.method(tls, "connect", (options: tls.ConnectionOptions) => {
    calls.push(options);
    const socket = new net.Socket(); // Never connected.
    queueMicrotask(() => socket.destroy(new Error("fixture peer rejects hybrid")));
    return socket;
  });
  await assert.rejects(pqFetch("https://fixture.invalid/tls", { method: "POST" }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].minVersion, "TLSv1.3");
  assert.equal(calls[0].maxVersion, "TLSv1.3");
  assert.equal(calls[0].ecdhCurve, "X25519MLKEM768");
  assert.equal(calls[0].rejectUnauthorized, true);
});

test("Postgres preserves URL and pool options and never sends startup/auth before TLS", async (t) => {
  const writes: Buffer[] = [];
  class Socket extends EventEmitter {
    host = "db.fixture.invalid";
    write(data: Buffer) {
      writes.push(Buffer.from(data));
      queueMicrotask(() => this.emit("data", Buffer.from("S")));
      return true;
    }
    destroy() { this.emit("close"); }
  }
  let negotiated: tls.ConnectionOptions | undefined;
  t.mock.method(tls, "connect", (options: tls.ConnectionOptions) => {
    negotiated = options;
    const socket = new Socket();
    queueMicrotask(() => socket.emit("error", new Error("fixture peer rejects hybrid")));
    return socket;
  });
  const options = { max: 1, ssl: postgresTLSOptions("postgres://fixture:synthetic@db.fixture.invalid/fixture"), socket: () => new Socket() as unknown as net.Socket };
  const client = postgres(
    "postgres://fixture:synthetic%40password@db.fixture.invalid:5433/fixture?sslmode=disable&application_name=fixture&connect_timeout=2",
    options
  );
  try {
    assert.equal(client.options.user, "fixture");
    assert.equal(client.options.pass, "synthetic@password");
    assert.equal(client.options.database, "fixture");
    assert.deepEqual(client.options.host, ["db.fixture.invalid"]);
    assert.deepEqual(client.options.port, [5433]);
    assert.equal(client.options.max, 1);
    assert.equal(client.options.connection.application_name, "fixture");
    await assert.rejects(client`select 1`, /fixture peer rejects hybrid/);
    assert.equal(negotiated?.minVersion, "TLSv1.3");
    assert.equal(negotiated?.maxVersion, "TLSv1.3");
    assert.equal(negotiated?.ecdhCurve, "X25519MLKEM768");
    assert.equal(negotiated?.rejectUnauthorized, true);
    assert.equal(negotiated?.servername, "db.fixture.invalid");
    assert.equal(writes.length, 1);
    assert.deepEqual([...writes[0]], [0, 0, 0, 8, 4, 210, 22, 47]);
  } finally {
    await client.end({ timeout: 0 });
  }
});

test("Unix socket selection remains local while every TCP host requires hybrid TLS", () => {
  const previous = process.env.PGHOST;
  try {
    process.env.PGHOST = "/fixture/socket";
    const url = "postgres:///fixture";
    assert.equal(postgresTLSOptions(url), false);
    assert.equal(drizzleTLSUrl(url), url);
    for (const host of ["localhost", "127.0.0.1", "remote.fixture.invalid"]) {
      const options = postgresTLSOptions(`postgres://fixture:synthetic@${host}/fixture`);
      assert.equal(typeof options, "object");
      assert.equal((options as tls.ConnectionOptions).ecdhCurve, "X25519MLKEM768");
    }
  } finally {
    if (previous === undefined) delete process.env.PGHOST;
    else process.env.PGHOST = previous;
  }
});

test("Drizzle URL adapter preserves native parsing and enforces CLI TLS defaults", (t) => {
  const saved = [tls.DEFAULT_MIN_VERSION, tls.DEFAULT_MAX_VERSION, tls.DEFAULT_ECDH_CURVE] as const;
  t.after(() => {
    [tls.DEFAULT_MIN_VERSION, tls.DEFAULT_MAX_VERSION, tls.DEFAULT_ECDH_CURVE] = saved;
  });
  for (const url of [
    "postgres://fixture:synthetic%40password@db.fixture.invalid:5433/fixture",
    "postgres://fixture:synthetic@db.fixture.invalid:5433,replica.fixture.invalid:5434/fixture?ssl=disable&sslmode=prefer&application_name=fixture&target_session_attrs=read-write",
    "postgres://fixture:synthetic@db.fixture.invalid/fixture?connect_timeout=2&sslmode=disable&sslmode=allow#fixture",
  ]) {
    const before = postgres(url, { max: 0 }).options;
    const after = postgres(drizzleTLSUrl(url), { max: 0 }).options;
    assert.equal(after.ssl, "verify-full");
    for (const key of ["user", "pass", "host", "port", "database", "connection", "target_session_attrs", "connect_timeout"] as const) {
      assert.deepEqual(after[key], before[key]);
    }
  }
  assert.equal(tls.DEFAULT_MIN_VERSION, "TLSv1.3");
  assert.equal(tls.DEFAULT_MAX_VERSION, "TLSv1.3");
  assert.equal(tls.DEFAULT_ECDH_CURVE, "X25519MLKEM768");
  assert.throws(() => drizzleTLSUrl(""), /DATABASE_URL is not set/);
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  try {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    assert.throws(() => drizzleTLSUrl("postgres://fixture:synthetic@db.fixture.invalid/fixture"), /certificate verification/);
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
  }
});

test("Drizzle CLI defaults offer only TLS 1.3 and the hybrid group on the wire", async (t) => {
  const saved = [tls.DEFAULT_MIN_VERSION, tls.DEFAULT_MAX_VERSION, tls.DEFAULT_ECDH_CURVE] as const;
  t.after(() => {
    [tls.DEFAULT_MIN_VERSION, tls.DEFAULT_MAX_VERSION, tls.DEFAULT_ECDH_CURVE] = saved;
  });
  drizzleTLSUrl("postgres://fixture:synthetic@db.fixture.invalid/fixture");
  let capture!: (value: Buffer) => void;
  const hello = new Promise<Buffer>((resolve) => { capture = resolve; });
  const wire = new Duplex({
    read() {},
    write(chunk, _encoding, done) { capture(Buffer.from(chunk)); done(); },
  });
  const socket = tls.connect({ socket: wire, servername: "db.fixture.invalid" });
  t.after(() => socket.destroy());
  const bytes = await hello;
  assert.equal(bytes[0], 22); // TLS handshake record.
  assert.equal(bytes[5], 1); // ClientHello.
  let offset = 5 + 4 + 2 + 32;
  offset += 1 + bytes[offset]; // Session ID.
  offset += 2 + bytes.readUInt16BE(offset); // Cipher suites.
  offset += 1 + bytes[offset]; // Compression methods.
  const end = offset + 2 + bytes.readUInt16BE(offset);
  offset += 2;
  const extensions = new Map<number, Buffer>();
  while (offset < end) {
    const type = bytes.readUInt16BE(offset);
    const length = bytes.readUInt16BE(offset + 2);
    extensions.set(type, bytes.subarray(offset + 4, offset + 4 + length));
    offset += 4 + length;
  }
  assert.deepEqual([...extensions.get(10)!], [0, 2, 0x11, 0xec]); // X25519MLKEM768 only.
  assert.deepEqual([...extensions.get(43)!], [2, 3, 4]); // TLS 1.3 only.
});

test("AI providers retain request credentials, payloads and parsed outputs", async (t) => {
  const mock = new MockAgent();
  mock.disableNetConnect();
  t.mock.method(Agent.prototype, "dispatch", (options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) =>
    mockDispatch(mock, options, handler)
  );
  t.after(() => mock.close());
  mock.get("https://api.openai.com").intercept({
    path: "/v1/chat/completions", method: "POST",
    headers: { authorization: "Bearer fixture-token", "content-type": "application/json" },
    body: (body: string) => JSON.parse(body).messages[0].content[1].image_url.url === "data:image/png;base64,fixture-image",
  }).reply(200, { choices: [{ message: { content: " x^2 " } }] });
  mock.get("https://api.anthropic.com").intercept({
    path: "/v1/messages", method: "POST",
    headers: { "x-api-key": "fixture-token", "anthropic-version": "2023-06-01" },
    body: (body: string) => JSON.parse(body).messages[0].content[0].source.data === "fixture-image",
  }).reply(200, { content: [{ type: "text", text: " x^2 " }] });
  mock.get("https://generativelanguage.googleapis.com").intercept({
    path: "/v1beta/models/gemini-2.0-flash:generateContent?key=fixture-token", method: "POST",
    body: (body: string) => JSON.parse(body).contents[0].parts[1].inline_data.data === "fixture-image",
  }).reply(200, { candidates: [{ content: { parts: [{ text: " x^2 " }] } }] });
  for (const name of ["openai", "anthropic", "google"]) {
    assert.equal(await getProvider(name)!.screenshotToLatex("fixture-image", "fixture-token"), "x^2");
  }
  mock.assertNoPendingInterceptors();
});

test("fetch redirects retain standard method/body/auth rules and reject HTTP before dispatch", async (t) => {
  const mock = new MockAgent();
  mock.disableNetConnect();
  const origins: string[] = [];
  t.mock.method(Agent.prototype, "dispatch", (options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) => {
    origins.push(String(options.origin));
    return mockDispatch(mock, options, handler);
  });
  t.after(() => mock.close());
  for (const status of [301, 302, 303, 307, 308]) {
    const keepsBody = status === 307 || status === 308;
    mock.get("https://fixture.invalid").intercept({ path: `/start${status}`, method: "POST" })
      .reply(status, "", { headers: { location: `/target${status}` } });
    mock.get("https://fixture.invalid").intercept({
      path: `/target${status}`, method: keepsBody ? "POST" : "GET",
      ...(keepsBody ? { body: "fixture-body" } : {}),
      headers: { authorization: "Bearer fixture-token" },
    }).reply(200, { ok: true });
    const response = await pqFetch(`https://fixture.invalid/start${status}`, {
      method: "POST", body: "fixture-body", headers: { authorization: "Bearer fixture-token" },
    });
    assert.deepEqual(await response.json(), { ok: true });
    mock.get("https://fixture.invalid").intercept({ path: `/downgrade${status}`, method: "POST" })
      .reply(status, "", { headers: { location: "http://fixture.invalid/plaintext" } });
    await assert.rejects(pqFetch(`https://fixture.invalid/downgrade${status}`, { method: "POST", body: "fixture-body" }),
      (error: Error & { cause?: Error }) => /requires HTTPS/.test(error.cause?.message ?? error.message));
  }
  mock.get("https://fixture.invalid").intercept({ path: "/cross", method: "POST" })
    .reply(307, "", { headers: { location: "https://other.fixture.invalid/target" } });
  mock.get("https://other.fixture.invalid").intercept({
    path: "/target", method: "POST", body: "fixture-body",
    headers: (headers: Record<string, string>) => !headers.authorization,
  }).reply(200, "{}");
  await (await pqFetch("https://fixture.invalid/cross", {
    method: "POST", body: "fixture-body", headers: { authorization: "Bearer fixture-token" },
  })).text();
  await assert.rejects(pqFetch("http://fixture.invalid/plaintext", {}));
  assert.ok(origins.every((origin) => origin.startsWith("https:")));
  mock.assertNoPendingInterceptors();
});
