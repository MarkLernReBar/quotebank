declare module "cloudflare:workers" {
  export interface SqlStorageCursor<T extends Record<string, unknown> = Record<string, unknown>> {
    toArray(): T[];
  }

  export interface SqlStorage {
    exec<T extends Record<string, unknown> = Record<string, unknown>>(
      query: string,
      ...bindings: unknown[]
    ): SqlStorageCursor<T>;
  }

  export interface DurableObjectStorage {
    readonly sql: SqlStorage;
  }

  export interface DurableObjectState {
    readonly storage: DurableObjectStorage;
    blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  }

  export class DurableObject<Env = Record<string, unknown>> {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
}
