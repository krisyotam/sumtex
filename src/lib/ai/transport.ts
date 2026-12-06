import { Agent, Dispatcher, fetch, type RequestInit } from "undici";
import { pqTLSOptions } from "../tls";

// Fetch dispatches every redirect through this guard, before opening a socket.
export class HTTPSOnlyDispatcher extends Dispatcher {
  private readonly transport: Dispatcher;

  constructor(transport: Dispatcher) {
    super();
    this.transport = transport;
  }

  override dispatch(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler
  ): boolean {
    if (!options.origin || new URL(options.origin).protocol !== "https:") {
      throw new Error("AI transport requires HTTPS, including redirects");
    }
    return this.transport.dispatch(options, handler);
  }
}

let dispatcher: Dispatcher | undefined;

export function pqFetch(url: string, options: RequestInit) {
  dispatcher ??= new HTTPSOnlyDispatcher(
    new Agent({ connect: pqTLSOptions() })
  );
  return fetch(url, { ...options, dispatcher });
}
