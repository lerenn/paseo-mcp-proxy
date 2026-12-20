import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { AnySchema, SchemaOutput } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { ListToolsResultSchema, type ListToolsResult, type Request } from "@modelcontextprotocol/sdk/types.js";
import type { JsonSchemaType, JsonSchemaValidator, jsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";

// The SDK's default AJV instance retains every newly parsed schema by identity.
// Keep a small per-client LRU by content. Each miss gets its own compiler so an
// evicted schema can be collected and a reused $id cannot select an old schema.
class OutputValidators implements jsonSchemaValidator {
  private readonly cache = new Map<string, JsonSchemaValidator<unknown>>();

  getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
    const key = JSON.stringify(schema);
    let validator = this.cache.get(key);
    if (validator) {
      this.cache.delete(key);
    } else {
      validator = new AjvJsonSchemaValidator().getValidator(schema);
      if (this.cache.size >= 128) this.cache.delete(this.cache.keys().next().value!);
    }
    this.cache.set(key, validator);
    return validator as JsonSchemaValidator<T>;
  }
}

export class ProxyClient extends Client {
  constructor() {
    super({ name: "paseo-mcp-proxy", version: "0.1.0" }, { jsonSchemaValidator: new OutputValidators() });
  }

  // SDK 1.32 replaces all tool metadata on each listTools call. Collect pages
  // before that step so validation and task requirements apply to every tool.
  override async request<T extends AnySchema>(
    request: Request,
    schema: T,
    options?: RequestOptions,
  ): Promise<SchemaOutput<T>> {
    const result = await super.request(request, schema, options);
    if (request.method !== "tools/list" || !Object.is(schema, ListToolsResultSchema)) return result;
    const list = result as ListToolsResult;
    const seen = new Set<string>();
    while (list.nextCursor) {
      const cursor = list.nextCursor;
      if (seen.has(cursor)) throw Error("Repeated tools/list cursor");
      seen.add(cursor);
      const page = await super.request(
        { ...request, params: { ...request.params, cursor } },
        ListToolsResultSchema,
        options,
      );
      list.tools.push(...page.tools);
      list.nextCursor = page.nextCursor;
    }
    return result;
  }
}
