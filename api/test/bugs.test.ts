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

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("F1: SSE spec compliance and UTF-8 flushing", () => {
  it("F1a: does not split an event when CRLF is split across chunks", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(createByteStream(["data: hello\r", "\ndata: world\r\n\r\n"])),
      );
    vi.stubGlobal("fetch", fetchMock);

    const events: SSEEvent[] = [];
    const run = (async () => {
      for await (const event of streamSSE("https://example.test/sse", { retries: 0 })) {
        events.push(event);
      }
    })();

    await vi.advanceTimersByTimeAsync(2000);
    await run;

    expect(events).toEqual([{ id: null, event: null, data: "hello\nworld", retry: undefined }]);
  });

  it("F1b: resets event type and retry on blank line even when block has no data", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(createByteStream(["event: stale\nretry: 500\n\ndata: actual\n\n"])),
      );
    vi.stubGlobal("fetch", fetchMock);

    const events: SSEEvent[] = [];
    const run = (async () => {
      for await (const event of streamSSE("https://example.test/sse", { retries: 0 })) {
        events.push(event);
      }
    })();

    await vi.advanceTimersByTimeAsync(2000);
    await run;

    expect(events).toEqual([{ id: null, event: null, data: "actual", retry: undefined }]);
  });

  it("F1c: commits id to Last-Event-ID on blank line even when block has no data", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(createByteStream(["id: 99\n\n"])))
      .mockResolvedValueOnce(new Response(createByteStream(["data: after\n\n"])));
    vi.stubGlobal("fetch", fetchMock);

    const events: SSEEvent[] = [];
    const run = (async () => {
      for await (const event of streamSSE("https://example.test/sse", { retries: 1 })) {
        events.push(event);
      }
    })();

    await vi.advanceTimersByTimeAsync(3000);
    await run;

    const secondHeaders = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(secondHeaders.get("Last-Event-ID")).toBe("99");
    expect(events).toEqual([{ id: "99", event: null, data: "after", retry: undefined }]);
  });

  it("F1d: clears lastEventId when an empty id field is received", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(createByteStream(["id: 1\ndata: one\n\nid:\ndata: two\n\n"])),
      )
      .mockResolvedValueOnce(new Response(createByteStream(["data: three\n\n"])));
    vi.stubGlobal("fetch", fetchMock);

    const events: SSEEvent[] = [];
    const run = (async () => {
      for await (const event of streamSSE("https://example.test/sse", { retries: 1 })) {
        events.push(event);
      }
    })();

    await vi.advanceTimersByTimeAsync(3000);
    await run;

    expect(events[0]?.id).toBe("1");
    expect(events[1]?.id).toBe("");
    const secondHeaders = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(secondHeaders.has("Last-Event-ID")).toBe(false);
  });

  it("F1g: clears caller-supplied Last-Event-ID after server sends an empty id field", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(createByteStream(["id:\ndata: reset\n\n"])))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const events: SSEEvent[] = [];
    const run = (async () => {
      for await (const event of streamSSE("https://example.test/sse", {
        headers: { "Last-Event-ID": "initial-10" },
        retries: 1,
      })) {
        events.push(event);
      }
    })();

    await vi.advanceTimersByTimeAsync(1500);
    await run;

    const firstHeaders = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    const secondHeaders = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(firstHeaders.get("Last-Event-ID")).toBe("initial-10");
    expect(secondHeaders.has("Last-Event-ID")).toBe(false);
    expect(events).toEqual([{ id: "", event: null, data: "reset", retry: undefined }]);
  });

  it("F1e: ignores retry values containing non-ASCII-digit characters", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          createByteStream(["retry: -500\ndata: neg\n\nretry: 100ms\ndata: suffix\n\n"]),
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const events: SSEEvent[] = [];
    const run = (async () => {
      for await (const event of streamSSE("https://example.test/sse", { retries: 0 })) {
        events.push(event);
      }
    })();

    await vi.advanceTimersByTimeAsync(2000);
    await run;

    expect(events).toEqual([
      { id: null, event: null, data: "neg", retry: undefined },
      { id: null, event: null, data: "suffix", retry: undefined },
    ]);
  });

  it("F1f: flushes trailing incomplete UTF-8 bytes as replacement character in stream()", async () => {
    // 0xE2 0x82 is the first 2 bytes of the 3-byte UTF-8 sequence for '€' (E2 82 AC)
    const truncatedEuro = new Uint8Array([0x61, 0xe2, 0x82]);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(createByteStream([truncatedEuro])));
    vi.stubGlobal("fetch", fetchMock);

    let result = "";
    for await (const chunk of stream("https://example.test/utf8")) {
      result += chunk;
    }

    expect(result).toBe("a\uFFFD");
  });
});

describe("F2: 204 No Content and 4xx fail-fast", () => {
  it("F2a: streamSSE() terminates cleanly on 204 No Content without retrying", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204, statusText: "No Content" }));
    vi.stubGlobal("fetch", fetchMock);

    const events: SSEEvent[] = [];
    for await (const event of streamSSE("https://example.test/sse", { retries: 3 })) {
      events.push(event);
    }

    expect(events).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("F2b: stream() fails immediately on 404 without retrying", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("nope", { status: 404, statusText: "Not Found" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(async () => {
      for await (const _chunk of stream("https://example.test/missing", { retries: 3 })) {
        // consume
      }
    }).rejects.toThrow("Client Error: 404 Not Found");

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("F2c: streamSSE() fails immediately on 401 without retrying", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unauth", { status: 401, statusText: "Unauthorized" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(async () => {
      for await (const _event of streamSSE("https://example.test/private", { retries: 3 })) {
        // consume
      }
    }).rejects.toThrow("Client Error: 401 Unauthorized");

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("F2d: retries transient 429 Too Many Requests and succeeds", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("slow down", { status: 429, statusText: "Too Many Requests" }),
      )
      .mockResolvedValueOnce(new Response(createByteStream(["ok"])));
    vi.stubGlobal("fetch", fetchMock);

    const run = (async () => {
      const out: string[] = [];
      for await (const chunk of stream("https://example.test/rate-limited", { retries: 1 })) {
        out.push(chunk);
      }
      return out;
    })();

    await vi.advanceTimersByTimeAsync(1500);
    expect(await run).toEqual(["ok"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("F3: Reader cancellation on early exit and abortable backoff", () => {
  it("F3a: cancels underlying ReadableStream when breaking early from stream()", async () => {
    const onCancel = vi.fn();
    let count = 0;
    const infiniteStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        count++;
        controller.enqueue(encoder.encode(`chunk-${count}`));
      },
      cancel() {
        onCancel();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(infiniteStream)),
    );

    const received: Array<string | Uint8Array> = [];
    for await (const chunk of stream("https://example.test/infinite")) {
      received.push(chunk);
      break;
    }

    expect(received).toEqual(["chunk-1"]);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("F3b: cancels underlying ReadableStream when breaking early from streamSSE()", async () => {
    const onCancel = vi.fn();
    let count = 0;
    const infiniteSSE = new ReadableStream<Uint8Array>({
      pull(controller) {
        count++;
        controller.enqueue(encoder.encode(`data: msg-${count}\n\n`));
      },
      cancel() {
        onCancel();
      },
    });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(infiniteSSE)));

    const received: SSEEvent[] = [];
    for await (const event of streamSSE("https://example.test/infinite-sse")) {
      received.push(event);
      break;
    }

    expect(received).toHaveLength(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("F3c: aborts immediately while sleeping in retry backoff", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});

    const ac = new AbortController();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("err", { status: 500, statusText: "Server Error" }));
    vi.stubGlobal("fetch", fetchMock);

    let settled = false;
    const promise = (async () => {
      for await (const _chunk of stream("https://example.test/slow-retry", {
        retries: 3,
        signal: ac.signal,
      })) {
        // consume
      }
    })().catch((err) => {
      settled = true;
      return err;
    });

    // Let first fetch fail and enter retry sleep
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false);

    // Abort during sleep; must reject immediately without advancing timers further
    ac.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(settled).toBe(true);
    const err = await promise;
    expect(err).toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("F3e: streamSSE() aborts immediately while waiting to reconnect after clean close", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});

    const ac = new AbortController();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(createByteStream(["retry: 30000\ndata: first\n\n"])));
    vi.stubGlobal("fetch", fetchMock);

    let settled = false;
    const promise = (async () => {
      for await (const _event of streamSSE("https://example.test/slow-reconnect", {
        retries: 3,
        signal: ac.signal,
      })) {
        // consume
      }
    })().catch((err) => {
      settled = true;
      return err;
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false);

    ac.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(settled).toBe(true);
    expect(await promise).toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("F3d: streamSSE() does not sleep retryInterval after exhausting retries on clean close", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(createByteStream(["retry: 30000\ndata: done\n\n"])));
    vi.stubGlobal("fetch", fetchMock);

    let finished = false;
    const run = (async () => {
      for await (const _event of streamSSE("https://example.test/finite", { retries: 0 })) {
        // consume
      }
      finished = true;
    })();

    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toBe(true);
    await run;
  });
});

describe("F4: HeadersInit support and spec-compliant request headers", () => {
  it("F4a: preserves Headers instance entries in stream() and streamSSE()", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(createByteStream(["ok"])))
      .mockResolvedValueOnce(new Response(createByteStream(["data: ok\n\n"])));
    vi.stubGlobal("fetch", fetchMock);

    for await (const _c of stream("https://example.test/a", {
      headers: new Headers({ Authorization: "Bearer tok-1" }),
      retries: 0,
    })) {
      // consume
    }

    for await (const _e of streamSSE("https://example.test/b", {
      headers: new Headers({ Authorization: "Bearer tok-2" }),
      retries: 0,
    })) {
      break;
    }

    const h1 = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    const h2 = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(h1.get("Authorization")).toBe("Bearer tok-1");
    expect(h2.get("Authorization")).toBe("Bearer tok-2");
  });

  it("F4b: accepts tuple array HeadersInit without corrupting headers", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(createByteStream(["ok"])));
    vi.stubGlobal("fetch", fetchMock);

    for await (const _c of stream("https://example.test/tuples", {
      headers: [["X-Api-Key", "abc"]],
      retries: 0,
    })) {
      // consume
    }

    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get("X-Api-Key")).toBe("abc");
    expect(headers.has("0")).toBe(false);
  });

  it("F4c: omits forbidden Connection header and sends Accept: text/event-stream in streamSSE()", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(createByteStream(["ok"])))
      .mockResolvedValueOnce(new Response(createByteStream(["data: ok\n\n"])));
    vi.stubGlobal("fetch", fetchMock);

    for await (const _c of stream("https://example.test/raw", { retries: 0 })) {
      // consume
    }
    for await (const _e of streamSSE("https://example.test/sse", { retries: 0 })) {
      break;
    }

    const rawHeaders = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    const sseHeaders = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(rawHeaders.has("Connection")).toBe(false);
    expect(sseHeaders.has("Connection")).toBe(false);
    expect(sseHeaders.get("Accept")).toBe("text/event-stream");
  });

  it("F4d: respects case-insensitive caller overrides for default headers", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(createByteStream(["data: ok\n\n"])));
    vi.stubGlobal("fetch", fetchMock);

    for await (const _e of streamSSE("https://example.test/override", {
      headers: { accept: "text/plain", "cache-control": "no-store" },
      retries: 0,
    })) {
      break;
    }

    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get("Accept")).toBe("text/plain");
    expect(headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("F5: Error cause preservation and negative retries guard", () => {
  it("F5a: preserves error.cause and handles non-Error throws without 'undefined'", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValueOnce("socket hung up");
    vi.stubGlobal("fetch", fetchMock);

    let caught: unknown;
    try {
      for await (const _e of streamSSE("https://example.test/fail", { retries: 0 })) {
        // consume
      }
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("socket hung up");
    expect((caught as Error).message).not.toContain("undefined");
    expect((caught as Error).cause).toBe("socket hung up");
  });

  it("F5b: still performs initial request when retries is negative", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(createByteStream(["data"])));
    vi.stubGlobal("fetch", fetchMock);

    const out: Array<string | Uint8Array> = [];
    for await (const chunk of stream("https://example.test/neg", { retries: -2 })) {
      out.push(chunk);
    }

    expect(out).toEqual(["data"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
