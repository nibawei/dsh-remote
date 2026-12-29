/** Bindings and variables this Worker expects. */
export interface Env {
  /**
   * The relay object that holds the gateway's outbound socket. SQLite-backed:
   * the Workers Free plan offers no other kind.
   */
  LINK: DurableObjectNamespace;
  /** The single account name, e.g. `dsh`. */
  ACCOUNT_NAME: string;
  /** Lowercase hex SHA-512 of the password. Set with `wrangler secret put`. */
  PASSWORD_SHA512: string;
  /**
   * Shared secret the gateway presents when it dials in. Also the HKDF input
   * the session-cookie signing key is derived from.
   */
  REGISTER_SECRET: string;
}
