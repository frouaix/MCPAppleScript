export type ErrorCode =
  | "AUTOMATION_DENIED"
  | "APP_NOT_RUNNING"
  | "SCRIPT_ERROR"
  | "TIMEOUT"
  | "INVALID_REQUEST"
  | "EXECUTOR_FAILED"
  | "POLICY_DENIED"
  | "CONFIG_ERROR"
  | "UNKNOWN_ERROR";

export class McpMacosAppsError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "McpMacosAppsError";
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export class PolicyDeniedError extends McpMacosAppsError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("POLICY_DENIED", message, details);
    this.name = "PolicyDeniedError";
  }
}

export class ExecutorError extends McpMacosAppsError {
  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(code, message, details);
    this.name = "ExecutorError";
  }
}

export class ConfigError extends McpMacosAppsError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("CONFIG_ERROR", message, details);
    this.name = "ConfigError";
  }
}
