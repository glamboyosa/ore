import { afterEach, describe, expect, it, vi } from "vitest";
import { stream, type SSEEvent, streamSSE } from "../src/index";

const encoder = new TextEncoder();

const createByteStream = (
  chunks: Array<string | Uint8Array>,
  onCancel?: () => void,
): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
    cancel() {
      onCancel?.();
    },
  });

const createMockResponse = (
  chunks: Array<string | Uint8Array>,
  init: ResponseInit = { status: 200 },
  onCancel?: () => void,
): Response => new Response(createByteStream(chunks, onCancel), init);

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("characterization: stream()", () => {
  it("streams decoded UTF-8 text chunks by default", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(createMockResponse(["Hello", " ", "world"]));
    vi.stubGlobal("fetch", fetchMock);

    const chunks: Array<string | Uint8Array> = [];
    for await (const chunk of stream("https://example.test/chat")) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual(["Hello", " ", "world"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("streams raw Uint8Array chunks when decode is false", async () => {
    const raw = new Uint8Array([1, 2, 3, 4]);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(createMockResponse([raw]));
    vi.stubGlobal("fetch", fetchMock);

    const chunks: Array<string | Uint8Array> = [];
    for await (const chunk of stream("https://example.test/bin", { decode: false })) {
      chunks.push(chunk);
    }

    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBeInstanceOf(Uint8Array);
    expect(Array.from(chunks[0] as Uint8Array)).toEqual([1, 2, 3, 4]);
  });

  it("retries on 5xx server error and succeeds on subsequent attempt", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("boom", { status: 500, statusText: "Internal Error" }))
      .mockResolvedValueOnce(createMockResponse(["recovered"]));
    vi.stubGlobal("fetch", fetchMock);

    const collect = (async () => {
      const out: Array<string | Uint8Array> = [];
      for await (const chunk of stream("https://example.test/retry", { retries: 2 })) {
        out.push(chunk);
      }
      return out;
    })();

    await vi.advanceTimersByTimeAsync(1500);
    expect(await collect).toEqual(["recovered"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rethrows immediately when aborted via AbortSignal", async () => {
    const ac = new AbortController();
    const abortError = new DOMException("Aborted", "AbortError");
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => {
      ac.abort();
      return Promise.reject(abortError);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(async () => {
      for await (const _chunk of stream("https://example.test/abort", { signal: ac.signal })) {
        // consume
      }
    }).rejects.toThrow("Aborted");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("characterization: streamSSE()", () => {
  it("parses standard SSE fields (id, event, multiline data, comments, retry)", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});

    const payload = [
      ": heartbeat comment\n",
      "id: evt-1\n",
      "event: update\n",
      "retry: 500\n",
      "data: line 1\n",
      "data: line 2\n",
      "\n",
      "data: second\n\n",
    ];
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(createMockResponse(payload));
    vi.stubGlobal("fetch", fetchMock);

    const events: SSEEvent[] = [];
    const run = (async () => {
      for await (const event of streamSSE("https://example.test/events", { retries: 0 })) {
        events.push(event);
      }
    })();

    await vi.advanceTimersByTimeAsync(1000);
    await run;

    expect(events).toEqual([
      { id: "evt-1", event: "update", data: "line 1\nline 2", retry: 500 },
      { id: "evt-1", event: null, data: "second", retry: undefined },
    ]);
  });

  it("ignores id fields containing NUL characters", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(createMockResponse(["id: bad\0id\ndata: hello\n\n"]));
    vi.stubGlobal("fetch", fetchMock);

    const events: SSEEvent[] = [];
    const run = (async () => {
      for await (const event of streamSSE("https://example.test/events", { retries: 0 })) {
        events.push(event);
      }
    })();

    await vi.advanceTimersByTimeAsync(1500);
    await run;

    expect(events).toEqual([{ id: null, event: null, data: "hello", retry: undefined }]);
  });

  it("sends Last-Event-ID on reconnect after receiving an event with id", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(createMockResponse(["id: 42\ndata: first\n\n"]))
      .mockResolvedValueOnce(createMockResponse(["data: second\n\n"]));
    vi.stubGlobal("fetch", fetchMock);

    const events: SSEEvent[] = [];
    const run = (async () => {
      for await (const event of streamSSE("https://example.test/events", { retries: 1 })) {
        events.push(event);
      }
    })();

    await vi.advanceTimersByTimeAsync(3000);
    await run;

    expect(events).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondInit = fetchMock.mock.calls[1]?.[1];
    const secondHeaders = new Headers(secondInit?.headers);
    expect(secondHeaders.get("Last-Event-ID")).toBe("42");
  });
});
