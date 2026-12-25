import type { EventEmitter } from "node:events";

export interface StdioTransportLifecycleTarget extends EventEmitter {
  readonly isClientConnected: boolean;
  readonly pid?: number | null;
}

export interface BindStdioCompanionOptions {
  readonly transport: StdioTransportLifecycleTarget;
  readonly engine: EventEmitter;
  readonly onConnected: () => void;
  readonly onDisconnect: () => void;
  readonly onError: (error: Error) => void;
  readonly onRejected?: (reason: string) => void;
}

/**
 * Shared lifecycle wiring for `StdioCompanionTransport` across `standalone` and `serve`.
 * Subscribes to the real transport events (`disconnected`, `error`, `clientRejected`)
 * and returns a symmetric cleanup callback to prevent listener leaks or zombie processes.
 */
export function bindStdioCompanionLifecycle(
  options: BindStdioCompanionOptions,
): () => void {
  const { transport, engine, onConnected, onDisconnect, onError, onRejected } =
    options;

  const handleDisconnected = (): void => {
    onDisconnect();
  };
  const handleError = (err: unknown): void => {
    onError(err instanceof Error ? err : new Error(String(err)));
  };
  const handleRejected = (info?: { readonly reason?: string }): void => {
    const reason = info?.reason ?? "unknown";
    if (onRejected) {
      onRejected(reason);
    } else {
      onError(new Error(`Windows companion rejected: ${reason}`));
    }
  };

  transport.once("disconnected", handleDisconnected);
  transport.once("error", handleError);
  transport.once("clientRejected", handleRejected);

  if (transport.isClientConnected) {
    onConnected();
  } else {
    engine.once("companionAuthenticated", onConnected);
  }

  return () => {
    transport.off("disconnected", handleDisconnected);
    transport.off("error", handleError);
    transport.off("clientRejected", handleRejected);
    engine.off("companionAuthenticated", onConnected);
  };
}

export function openLauncherUi(
  bridge: { open(): void } | undefined,
  engine: { open(): void },
): void {
  if (bridge) {
    bridge.open();
  } else {
    engine.open();
  }
}
