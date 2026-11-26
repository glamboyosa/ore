import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { stream, type SSEEvent, streamSSE } from "../src/index";

const encoder = new TextEncoder();

const createByteStream = (chunks: string[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Feature: HTTP request options (method, body, credentials, custom fetch)", () => {
  it("supports POST with JSON body and credentials in stream()", async () => {
    const customFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(createByteStream(["Hello", " AI"])));

    const payload = JSON.stringify({ model: "gpt-4o", stream: true });
    const chunks: string[] = [];
    for await (const chunk of stream("https://api.example.test/v1/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
      body: payload,
      credentials: "include",
      fetch: customFetch,
    })) {
      expectTypeOf(chunk).toEqualTypeOf<string>();
      chunks.push(chunk);
    }

    expect(chunks).toEqual(["Hello", " AI"]);
    expect(customFetch).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = customFetch.mock.calls[0]!;
    expect(calledUrl).toBe("https://api.example.test/v1/chat");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(payload);
    expect(init?.credentials).toBe("include");
    const sentHeaders = new Headers(init?.headers);
    expect(sentHeaders.get("Content-Type")).toBe("application/json");
    expect(sentHeaders.get("Authorization")).toBe("Bearer test-token");
  });

  it("supports POST with JSON body and custom fetch in streamSSE()", async () => {
    const customFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(createByteStream(['event: delta\ndata: {"token":"hi"}\n\n'])),
      );

    const payload = JSON.stringify({ prompt: "hello" });
    const events: SSEEvent[] = [];
    for await (const event of streamSSE("https://api.example.test/v1/sse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      credentials: "same-origin",
      retries: 0,
      fetch: customFetch,
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      { id: null, event: "delta", data: '{"token":"hi"}', retry: undefined },
    ]);
    expect(customFetch).toHaveBeenCalledTimes(1);
    const [, init] = customFetch.mock.calls[0]!;
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(payload);
    expect(init?.credentials).toBe("same-origin");
    expect(new Headers(init?.headers).get("Accept")).toBe("text/event-stream");
  });

  it("narrows stream() return type based on decode option", async () => {
    const customFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(createByteStream(["text"])))
      .mockResolvedValueOnce(new Response(createByteStream(["bytes"])));

    for await (const chunk of stream("https://api.example.test/text", {
      decode: true,
      fetch: customFetch,
    })) {
      expectTypeOf(chunk).toEqualTypeOf<string>();
      expect(chunk).toBe("text");
    }

    for await (const chunk of stream("https://api.example.test/bytes", {
      decode: false,
      fetch: customFetch,
    })) {
      expectTypeOf(chunk).toEqualTypeOf<Uint8Array>();
      expect(chunk).toBeInstanceOf(Uint8Array);
    }
  });

  it("sets duplex: 'half' and does not retry a non-replayable ReadableStream body after failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const customFetch = vi.fn<typeof fetch>().mockImplementation((url, init) => {
      // Constructing a real Request verifies Node/Chromium Fetch accepts the init (requires duplex: "half").
      const req = new Request(url, init);
      expect(req.method).toBe("POST");
      return Promise.resolve(new Response("err", { status: 500, statusText: "Server Error" }));
    });

    const requestBody = createByteStream(["upload-data"]);
    await expect(async () => {
      for await (const _chunk of stream("https://api.example.test/upload", {
        method: "POST",
        body: requestBody,
        retries: 3,
        fetch: customFetch,
      })) {
        // consume
      }
    }).rejects.toThrow("Server Error: 500 Server Error");

    expect(customFetch).toHaveBeenCalledTimes(1);
  });

  it("sets duplex: 'half' and does not reconnect streamSSE() on EOF when body is a ReadableStream", async () => {
    const customFetch = vi.fn<typeof fetch>().mockImplementation((url, init) => {
      const req = new Request(url, init);
      expect(req.method).toBe("POST");
      return Promise.resolve(new Response(createByteStream(["data: done\n\n"])));
    });

    const events: SSEEvent[] = [];
    for await (const event of streamSSE("https://api.example.test/upload-sse", {
      method: "POST",
      body: createByteStream(["payload"]),
      retries: 3,
      fetch: customFetch,
    })) {
      events.push(event);
    }

    expect(events).toEqual([{ id: null, event: null, data: "done", retry: undefined }]);
    expect(customFetch).toHaveBeenCalledTimes(1);
  });

  it("preserves globalThis binding when invoking default fetch", async () => {
    const boundFetch = vi.fn(function (this: unknown) {
      if (this !== globalThis) {
        return Promise.reject(new TypeError("Illegal invocation"));
      }
      return Promise.resolve(new Response(createByteStream(["ok"])));
    });
    vi.stubGlobal("fetch", boundFetch);

    const out: string[] = [];
    for await (const chunk of stream("https://api.example.test/bound")) {
      out.push(chunk);
    }

    expect(out).toEqual(["ok"]);
    expect(boundFetch).toHaveBeenCalledTimes(1);
  });

  it("cancels discarded response body on non-OK HTTP status", async () => {
    const onCancel = vi.fn();
    const errorStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("error payload"));
      },
      cancel() {
        onCancel();
      },
    });
    const customFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(errorStream, { status: 404, statusText: "Not Found" }));

    await expect(async () => {
      for await (const _chunk of stream("https://api.example.test/missing", {
        fetch: customFetch,
      })) {
        // consume
      }
    }).rejects.toThrow("Client Error: 404 Not Found");

    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
