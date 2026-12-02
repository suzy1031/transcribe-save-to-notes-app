import type { LambdaContextLike } from "../interfaces/shared.ts";

export interface BunFetchHandler {
  fetch(request: Request): Promise<Response>;
}

function parseDeadlineMs(headerValue: string | null): number {
  if (!headerValue) return Number.POSITIVE_INFINITY;
  const parsed = Number(headerValue);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

function isBunLambdaRequest(value: unknown): value is {
  requestId: string;
  functionArn: string;
  event: unknown;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.requestId === "string" && typeof record.functionArn === "string" && "event" in record;
}

async function parseEvent(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.trim() === "") return {};
  const parsed: unknown = JSON.parse(text);
  // Bun Lambda レイヤーは非 HTTP イベントを { requestId, traceId, functionArn, deadlineMs, event } でラップして渡す
  if (isBunLambdaRequest(parsed)) {
    return parsed.event ?? {};
  }
  return parsed;
}

export function bunLambdaHandler<TResult>(
  handler: (event: unknown, context: LambdaContextLike) => Promise<TResult>,
): BunFetchHandler {
  return {
    async fetch(request: Request): Promise<Response> {
      const deadlineMs = parseDeadlineMs(request.headers.get("x-amzn-deadline-ms"));
      const context: LambdaContextLike = {
        getRemainingTimeInMillis: () =>
          Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - Date.now()) : Number.POSITIVE_INFINITY,
      };
      const event = await parseEvent(request);
      const result = await handler(event, context);
      return Response.json(result ?? {});
    },
  };
}
