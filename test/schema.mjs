// Snapshot the public schema shape, omitting descriptive text and newly imposed bounds.
export function toolSchemaSignatures(tools) {
  function signature(schema) {
    if (schema.enum) return schema.enum.join("|");
    if (schema.type === "array") return `[${signature(schema.items)}]`;
    if (schema.type === "object") {
      return Object.entries(schema.properties ?? {}).sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}${schema.required?.includes(key) ? "" : "?"}:${signature(value)}`).join(", ");
    }
    return schema.type;
  }
  return Object.fromEntries(tools.map(({ name, inputSchema }) => [name, signature(inputSchema)]));
}
