import type { DurableObjectState } from "cloudflare:workers";

/** Minimal runtime base class mirroring `cloudflare:workers` `DurableObject` for Node Vitest suites. */
export class DurableObject<Env = Record<string, unknown>> {
  protected readonly ctx: DurableObjectState;
  protected readonly env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
