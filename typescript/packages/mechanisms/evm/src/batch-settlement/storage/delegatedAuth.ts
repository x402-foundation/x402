/**
 * Deposit-time caller identity bound to a channel so later delegated verify and
 * settle steps can be correlated to the same service.
 */
export interface DelegatedAuthBinding {
  channelId: string;
  network: string;
  callerIdentity: string;
  receiver: string;
  /** Identifies the deposit that created the binding. `get` does not return it. */
  openToken?: string;
}

/**
 * Thrown by {@link DelegatedAuthStore.bind} when a different caller identity
 * already owns the `(channelId, network)` key.
 */
export class DelegatedAuthIdentityConflictError extends Error {
  /** Creates a first-writer-wins identity conflict error. */
  constructor() {
    super("delegated auth binding already exists for a different identity");
    this.name = "DelegatedAuthIdentityConflictError";
  }
}

/**
 * Persists delegated caller-identity bindings for batch-settlement channels.
 *
 * The SDK removes a binding only through {@link revertBind}, after the deposit
 * that created it definitively failed. {@link bind} must be durable before
 * returning so subsequent {@link get} calls observe the row.
 */
export interface DelegatedAuthStore {
  /**
   * First-writer-wins insert. Returns `true` only when this call inserted the row.
   * Same identity on an existing row returns `false` and clears its open token;
   * a different identity throws {@link DelegatedAuthIdentityConflictError} and
   * leaves the row untouched.
   *
   * @param binding - Binding to store.
   * @returns `true` if a new row was created, `false` if the same identity already owned it.
   */
  bind(binding: DelegatedAuthBinding): Promise<boolean>;
  /**
   * Returns a copy of the stored binding without `openToken`, or `undefined` when absent.
   *
   * @param channelId - Channel identifier.
   * @param network - CAIP-2 network identifier.
   * @returns Stored binding without `openToken`, or `undefined`.
   */
  get(channelId: string, network: string): Promise<DelegatedAuthBinding | undefined>;
  /**
   * Optional batch lookup returning copies of stored bindings without `openToken`. The
   * result must contain every requested channel that has a stored binding: an omitted
   * entry is treated as unbound, exactly like `get` returning `undefined`. Channels
   * without a binding may be omitted. Callers match returned keys case-insensitively.
   *
   * @param channelIds - Channel identifiers to fetch.
   * @param network - CAIP-2 network identifier.
   * @returns Map of channel identifier to stored binding without `openToken`.
   */
  getMany?(channelIds: string[], network: string): Promise<Map<string, DelegatedAuthBinding>>;
  /**
   * Deletes the binding only when `openToken` is non-empty and matches the stored token.
   *
   * @param channelId - Channel identifier.
   * @param network - CAIP-2 network identifier.
   * @param openToken - Deposit-scoped revert token.
   */
  revertBind(channelId: string, network: string, openToken: string): Promise<void>;
}

/**
 * Builds the composite map key for a `(channelId, network)` binding.
 *
 * @param channelId - Channel identifier.
 * @param network - CAIP-2 network identifier.
 * @returns Normalized key string.
 */
function bindingKey(channelId: string, network: string): string {
  return `${network}:${channelId.toLowerCase()}`;
}

/**
 * Copies a stored binding without exposing `openToken`.
 *
 * @param binding - Stored binding.
 * @returns Public binding copy.
 */
function toPublicBinding(binding: DelegatedAuthBinding): DelegatedAuthBinding {
  return {
    channelId: binding.channelId,
    network: binding.network,
    callerIdentity: binding.callerIdentity,
    receiver: binding.receiver,
  };
}

/**
 * Volatile in-memory {@link DelegatedAuthStore}. A multi-replica facilitator
 * must inject a shared durable implementation; a lost binding fails closed.
 */
export class InMemoryDelegatedAuthStore implements DelegatedAuthStore {
  private readonly bindings = new Map<string, DelegatedAuthBinding>();

  /**
   * Inserts a binding first-writer-wins.
   *
   * @param binding - Binding to store.
   * @returns `true` if inserted, `false` if already bound to the same identity.
   */
  async bind(binding: DelegatedAuthBinding): Promise<boolean> {
    const key = bindingKey(binding.channelId, binding.network);
    const existing = this.bindings.get(key);
    if (!existing) {
      this.bindings.set(key, { ...binding });
      return true;
    }
    if (existing.callerIdentity !== binding.callerIdentity) {
      throw new DelegatedAuthIdentityConflictError();
    }
    this.bindings.set(key, { ...existing, openToken: "" });
    return false;
  }

  /**
   * Returns a copy of the binding without `openToken`, or `undefined` if absent.
   *
   * @param channelId - Channel identifier.
   * @param network - CAIP-2 network identifier.
   * @returns Binding copy without `openToken`, or `undefined`.
   */
  async get(channelId: string, network: string): Promise<DelegatedAuthBinding | undefined> {
    const existing = this.bindings.get(bindingKey(channelId, network));
    return existing ? toPublicBinding(existing) : undefined;
  }

  /**
   * Returns copies of bindings without `openToken` for all matching channels.
   *
   * @param channelIds - Channel identifiers.
   * @param network - CAIP-2 network identifier.
   * @returns Map of lowercase channelId to public binding copy.
   */
  async getMany(channelIds: string[], network: string): Promise<Map<string, DelegatedAuthBinding>> {
    const result = new Map<string, DelegatedAuthBinding>();
    const prefix = `${network}:`;
    for (const channelId of channelIds) {
      const lower = channelId.toLowerCase();
      const existing = this.bindings.get(prefix + lower);
      if (existing) {
        result.set(lower, toPublicBinding(existing));
      }
    }
    return result;
  }

  /**
   * Deletes the binding only when `openToken` is non-empty and matches.
   *
   * @param channelId - Channel identifier.
   * @param network - CAIP-2 network identifier.
   * @param openToken - Deposit-scoped revert token.
   */
  async revertBind(channelId: string, network: string, openToken: string): Promise<void> {
    if (!openToken) {
      return;
    }
    const key = bindingKey(channelId, network);
    const existing = this.bindings.get(key);
    if (existing && existing.openToken === openToken) {
      this.bindings.delete(key);
    }
  }
}
