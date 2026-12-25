import type { NextFunction, Request, Response } from "express";
import type { z } from "zod";
import { log } from "../config";

/** An error with an HTTP status; every API error is rendered as `{ code, message, details }`. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

/** Validate untrusted input at the boundary; a failure becomes a 400 listing every issue. */
export const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      "request validation failed",
      r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    );
  }
  return r.data;
};

export const errorHandler = (err: unknown, _req: Request, res: Response, _next: NextFunction): void => {
  if (err instanceof ApiError) {
    res.status(err.status).json({ code: err.code, message: err.message, details: err.details ?? null });
    return;
  }
  if (err instanceof SyntaxError || (err instanceof Error && "type" in err && err.type === "entity.too.large")) {
    res.status(400).json({ code: "BAD_REQUEST", message: "malformed or oversized request body", details: null });
    return;
  }
  log("error", "unhandled request error", { error: err instanceof Error ? (err.stack ?? err.message) : String(err) });
  res.status(500).json({ code: "INTERNAL_ERROR", message: "internal server error", details: null });
};
