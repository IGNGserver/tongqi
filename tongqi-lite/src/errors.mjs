export class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

export function assert(condition, code, message) {
  if (!condition) throw new ToolError(code, message);
}

export function errorPayload(error) {
  if (error instanceof ToolError) {
    return { code: error.code, message: error.message };
  }
  return { code: "INTERNAL", message: "内部错误，查看 MCP 服务 stderr 日志。" };
}
