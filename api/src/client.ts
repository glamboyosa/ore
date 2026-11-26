import { createSSEParser } from "./sse";

export interface OreOptions {
  headers?: HeadersInit;
  retries?: number;
  signal?: AbortSignal;
  method?: string;
  body?: BodyInit | null;
  credentials?: RequestCredentials;
  fetch?: typeof globalThis.fetch;
}

export interface SSEEvent {
  id: string | null;
  event: string | null;
  data: string;
  retry?: number;
}

export interface StreamOptions extends OreOptions {
  decode?: boolean;
}

class NonRetryableError extends Error {}

const isNonRetryableClientStatus = (status: number): boolean =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;

const normalizeRetries = (retries: number): number =>
  Number.isNaN(retries) ? 0 : Math.max(0, retries);

const formatErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const createAbortError = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException("The operation was aborted.", "AbortError");

const delay = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }

  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createAbortError(signal!));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
};

const buildHeaders = (
  customHeaders: HeadersInit | undefined,
  defaults: Record<string, string>,
): Headers => {
  const headers = new Headers(customHeaders);
  for (const [key, value] of Object.entries(defaults)) {
    if (!headers.has(key)) {
      headers.set(key, value);
    }
  }
  return headers;
};

type FetchRequestInit = RequestInit & { duplex?: "half" };

const isNonReplayableBody = (body: BodyInit | null | undefined): boolean =>
  typeof ReadableStream !== "undefined" && body instanceof ReadableStream;

const buildRequestInit = (
  method: string,
  headers: Headers,
  signal: AbortSignal | undefined,
  body: BodyInit | null | undefined,
  credentials: RequestCredentials | undefined,
): FetchRequestInit => {
  const init: FetchRequestInit = { method, headers, signal };
  if (body !== undefined) {
    init.body = body;
    // Fetch Standard / Node undici & Chromium require duplex: "half" for streaming request bodies.
    if (isNonReplayableBody(body)) {
      init.duplex = "half";
    }
  }
  if (credentials !== undefined) {
    init.credentials = credentials;
  }
  return init;
};

const invokeFetch = (
  customFetch: typeof globalThis.fetch | undefined,
  url: string,
  init: FetchRequestInit,
): Promise<Response> => (customFetch ? customFetch(url, init) : globalThis.fetch(url, init));

/**
 * Fetches a stream from a URL and yields raw chunks.
 * Handles connection retries.
 *
 * @param url - The URL to stream from
 * @param options - Configuration options
 */
export function stream(
  url: string,
  options?: Omit<StreamOptions, "decode"> & { decode?: true },
): AsyncGenerator<string, void, unknown>;
export function stream(
  url: string,
  options: Omit<StreamOptions, "decode"> & { decode: false },
): AsyncGenerator<Uint8Array, void, unknown>;
export function stream(
  url: string,
  options?: StreamOptions,
): AsyncGenerator<string | Uint8Array, void, unknown>;
export async function* stream(
  url: string,
  options?: StreamOptions,
): AsyncGenerator<string | Uint8Array, void, unknown> {
  const {
    headers: customHeaders,
    retries = 3,
    signal,
    decode = true,
    method = "GET",
    body,
    credentials,
    fetch: customFetch,
  } = options || {};

  const maxRetries = normalizeRetries(retries);
  const nonReplayable = isNonReplayableBody(body);
  let retryCount = 0;

  while (retryCount <= maxRetries) {
    try {
      const headers = buildHeaders(customHeaders, { "Cache-Control": "no-cache" });
      const response = await invokeFetch(
        customFetch,
        url,
        buildRequestInit(method, headers, signal, body, credentials),
      );

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (isNonRetryableClientStatus(response.status)) {
          throw new NonRetryableError(`Client Error: ${response.status} ${response.statusText}`);
        }
        if (response.status >= 400 && response.status < 500) {
          throw new Error(`Client Error: ${response.status} ${response.statusText}`);
        }
        throw new Error(`Server Error: ${response.status} ${response.statusText}`);
      }

      if (!response.body) {
        throw new Error("Response body is null");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let streamDone = false;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            streamDone = true;
            break;
          }

          if (decode) {
            yield decoder.decode(value, { stream: true });
          } else {
            yield value;
          }
        }

        if (decode) {
          const trailing = decoder.decode();
          if (trailing.length > 0) {
            yield trailing;
          }
        }
      } finally {
        if (!streamDone) {
          await reader.cancel().catch(() => {});
        }
        reader.releaseLock();
      }

      return;
    } catch (error: unknown) {
      if (signal?.aborted || error instanceof NonRetryableError || nonReplayable) {
        throw error;
      }

      console.error("Stream error:", error);
      retryCount++;

      if (retryCount > maxRetries) {
        throw new Error(
          `Max retries (${maxRetries}) exceeded. Last error: ${formatErrorMessage(error)}`,
          { cause: error },
        );
      }

      await delay(1000 * retryCount, signal);
    }
  }
}

/**
 * Fetches a stream and parses it as Server-Sent Events (SSE).
 * Handles 'data', 'event', 'id', 'retry' fields and automatic reconnection.
 *
 * @param url - The URL to stream from
 * @param options - Configuration options
 */
export async function* streamSSE(
  url: string,
  options?: OreOptions,
): AsyncGenerator<SSEEvent, void, unknown> {
  const {
    headers: customHeaders,
    retries = 3,
    signal,
    method = "GET",
    body,
    credentials,
    fetch: customFetch,
  } = options || {};

  const maxRetries = normalizeRetries(retries);
  const nonReplayable = isNonReplayableBody(body);
  let lastEventId: string | null = null;
  let retryCount = 0;
  let retryInterval = 1000;

  while (retryCount <= maxRetries) {
    try {
      const headers = buildHeaders(customHeaders, {
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
      });
      if (lastEventId !== null) {
        if (lastEventId === "") {
          headers.delete("Last-Event-ID");
        } else {
          headers.set("Last-Event-ID", lastEventId);
        }
      }

      const response = await invokeFetch(
        customFetch,
        url,
        buildRequestInit(method, headers, signal, body, credentials),
      );

      // WHATWG HTML §9.2.5: HTTP 204 No Content signals the client to stop reconnecting.
      if (response.status === 204) {
        await response.body?.cancel().catch(() => {});
        return;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (isNonRetryableClientStatus(response.status)) {
          throw new NonRetryableError(`Client Error: ${response.status} ${response.statusText}`);
        }
        throw new Error(`Failed to connect: ${response.status} ${response.statusText}`);
      }

      if (!response.body) {
        throw new Error("Response body is null");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = createSSEParser(lastEventId, retryInterval);
      let streamDone = false;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            streamDone = true;
            break;
          }

          const parsed = parser.feed(decoder.decode(value, { stream: true }));
          lastEventId = parsed.lastEventId;
          retryInterval = parsed.retryInterval;
          for (const event of parsed.events) {
            yield event;
          }
        }

        const trailing = decoder.decode();
        if (trailing.length > 0) {
          const parsed = parser.feed(trailing);
          lastEventId = parsed.lastEventId;
          retryInterval = parsed.retryInterval;
          for (const event of parsed.events) {
            yield event;
          }
        }
      } finally {
        if (!streamDone) {
          await reader.cancel().catch(() => {});
        }
        reader.releaseLock();
      }

      if (signal?.aborted) {
        throw createAbortError(signal);
      }

      if (retryCount >= maxRetries || nonReplayable) {
        return;
      }

      console.log("Stream closed by server, reconnecting...");
      retryCount++;
      await delay(retryInterval, signal);
    } catch (error: unknown) {
      if (signal?.aborted || error instanceof NonRetryableError || nonReplayable) {
        throw error;
      }

      console.error("SSE error:", error);
      retryCount++;
      if (retryCount > maxRetries) {
        throw new Error(`Max retries exceeded. Last error: ${formatErrorMessage(error)}`, {
          cause: error,
        });
      }
      await delay(retryInterval, signal);
    }
  }
}
