import type { ServerInitState } from "../server";
import {
  InitializedHTTPResourceServer,
  PaywallProvider,
  x402HTTPResourceServer,
} from "./x402HTTPResourceServer";
import { attachBackgroundInitHandler } from "./backgroundInit";

/**
 * An HTTP resource server paired with its deferred facilitator initialization.
 */
export interface PreparedHttpServer {
  httpServer: x402HTTPResourceServer<ServerInitState>;

  /**
   * Initializes the facilitator once and resolves with the initialized server.
   * A rejection leaves the next call free to retry.
   *
   * @returns Resolves with {@link InitializedHTTPResourceServer} after initialization succeeds
   */
  init: () => Promise<InitializedHTTPResourceServer>;
}

type PrepareInitState =
  | { status: "ready"; server: InitializedHTTPResourceServer }
  | { status: "idle"; server: x402HTTPResourceServer<ServerInitState> }
  | {
      status: "initializing";
      server: x402HTTPResourceServer<ServerInitState>;
      promise: Promise<InitializedHTTPResourceServer>;
    };

export function prepareHttpServer(
  httpServer: x402HTTPResourceServer<ServerInitState>,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: true,
): PreparedHttpServer;
export function prepareHttpServer(
  httpServer: InitializedHTTPResourceServer,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
): PreparedHttpServer;
/**
 * Registers an optional paywall and wires facilitator initialization.
 *
 * When `syncFacilitatorOnStart` is `true` (default), accepts an uninitialized or
 * initialized server and triggers background initialization. When `syncFacilitatorOnStart`
 * is `false`, requires an already-{@link InitializedHTTPResourceServer} at compile time.
 *
 * A retryable failure is retried on the next `init()` call. A fatal error from
 * the startup `initialize()` call exits the process.
 *
 * @param httpServer - Pre-configured x402HTTPResourceServer instance
 * @param paywall - Optional paywall provider for custom payment UI
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on start (defaults to true)
 * @returns The HTTP server instance with its initialization function
 */
export function prepareHttpServer(
  httpServer: x402HTTPResourceServer<ServerInitState>,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
): PreparedHttpServer {
  if (paywall) {
    httpServer.registerPaywallProvider(paywall);
  }

  let state: PrepareInitState;
  if (syncFacilitatorOnStart) {
    const promise = httpServer.initialize();
    attachBackgroundInitHandler(promise);
    state = { status: "initializing", server: httpServer, promise };
  } else {
    state = { status: "ready", server: httpServer as InitializedHTTPResourceServer };
  }

  const awaitInit = async (
    server: x402HTTPResourceServer<ServerInitState>,
    promise: Promise<InitializedHTTPResourceServer>,
  ): Promise<InitializedHTTPResourceServer> => {
    try {
      const initialized = (await promise) ?? (server as InitializedHTTPResourceServer);
      state = { status: "ready", server: initialized };
      return initialized;
    } catch (error) {
      if (state.status === "initializing" && state.promise === promise) {
        state = { status: "idle", server };
      }
      throw error;
    }
  };

  return {
    httpServer,
    async init(): Promise<InitializedHTTPResourceServer> {
      switch (state.status) {
        case "ready":
          return state.server;
        case "idle": {
          const { server } = state;
          const promise = server.initialize();
          state = { status: "initializing", server, promise };
          return awaitInit(server, promise);
        }
        case "initializing":
          return awaitInit(state.server, state.promise);
        /* v8 ignore start */
        default: {
          const _exhaustive: never = state;
          return _exhaustive;
        }
        /* v8 ignore stop */
      }
    },
  };
}
