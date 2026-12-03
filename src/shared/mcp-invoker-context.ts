import { AsyncLocalStorage } from "node:async_hooks";

const invokerSessionKeyStore = new AsyncLocalStorage<string | undefined>();
const clientRequestTimeoutStore = new AsyncLocalStorage<number | undefined>();

export function runWithMcpInvokerSessionKey<T>(sessionKey: string | undefined, fn: () => T): T {
  return invokerSessionKeyStore.run(sessionKey?.trim() || undefined, fn);
}

export function getMcpInvokerSessionKey(): string | undefined {
  return invokerSessionKeyStore.getStore();
}

/** 调用方声明的 MCP 单次请求超时（毫秒）；没声明就是 undefined */
export function runWithMcpClientRequestTimeout<T>(timeoutMs: number | undefined, fn: () => T): T {
  return clientRequestTimeoutStore.run(timeoutMs, fn);
}

export function getMcpClientRequestTimeoutMs(): number | undefined {
  return clientRequestTimeoutStore.getStore();
}
