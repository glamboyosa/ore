import type { SSEEvent } from "./client";

export interface SSEParseResult {
  events: SSEEvent[];
  lastEventId: string | null;
  retryInterval: number;
}

export interface SSEParser {
  feed: (chunk: string) => SSEParseResult;
}

export const createSSEParser = (
  initialLastEventId: string | null,
  initialRetryInterval: number,
): SSEParser => {
  let buffer = "";
  let skipLeadingLF = false;
  let lastEventId = initialLastEventId;
  let pendingLastEventId = initialLastEventId;
  let retryInterval = initialRetryInterval;

  let data = "";
  let eventType: string | null = null;
  let retry: number | undefined;
  let hasData = false;

  const parseFieldLine = (line: string): void => {
    if (line.startsWith(":")) {
      return;
    }

    const colonIndex = line.indexOf(":");
    let field = "";
    let valueStr = "";

    if (colonIndex === -1) {
      field = line;
      valueStr = "";
    } else {
      field = line.slice(0, colonIndex);
      valueStr = line.slice(colonIndex + 1);
      if (valueStr.startsWith(" ")) {
        valueStr = valueStr.slice(1);
      }
    }

    switch (field) {
      case "data": {
        data += `${valueStr}\n`;
        hasData = true;
        break;
      }
      case "event": {
        eventType = valueStr;
        break;
      }
      case "id": {
        if (!valueStr.includes("\0")) {
          pendingLastEventId = valueStr;
        }
        break;
      }
      case "retry": {
        // WHATWG HTML §9.2.6: retry value must consist solely of ASCII digits.
        if (/^\d+$/.test(valueStr)) {
          const parsed = Number.parseInt(valueStr, 10);
          if (Number.isSafeInteger(parsed)) {
            retryInterval = parsed;
            retry = parsed;
          }
        }
        break;
      }
    }
  };

  const dispatchEvent = (): SSEEvent | null => {
    // WHATWG HTML §9.2.6: commit last event ID buffer before checking data buffer.
    lastEventId = pendingLastEventId;

    if (!hasData) {
      data = "";
      eventType = null;
      retry = undefined;
      return null;
    }

    const eventData = data.endsWith("\n") ? data.slice(0, -1) : data;
    const event: SSEEvent = {
      id: lastEventId,
      event: eventType,
      data: eventData,
      retry,
    };

    data = "";
    eventType = null;
    retry = undefined;
    hasData = false;
    return event;
  };

  const processLine = (line: string, events: SSEEvent[]): void => {
    if (line === "") {
      const event = dispatchEvent();
      if (event) {
        events.push(event);
      }
      return;
    }
    parseFieldLine(line);
  };

  return {
    feed: (rawChunk: string): SSEParseResult => {
      const events: SSEEvent[] = [];
      if (rawChunk.length === 0) {
        return { events, lastEventId, retryInterval };
      }

      let chunk = rawChunk;
      if (skipLeadingLF) {
        skipLeadingLF = false;
        if (chunk.charCodeAt(0) === 10) {
          chunk = chunk.slice(1);
        }
      }

      if (chunk.length === 0) {
        return { events, lastEventId, retryInterval };
      }

      const text = buffer + chunk;
      let lineStart = 0;

      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code === 13) {
          processLine(text.slice(lineStart, i), events);
          if (i + 1 < text.length) {
            if (text.charCodeAt(i + 1) === 10) {
              i++;
            }
          } else {
            skipLeadingLF = true;
          }
          lineStart = i + 1;
        } else if (code === 10) {
          processLine(text.slice(lineStart, i), events);
          lineStart = i + 1;
        }
      }

      buffer = text.slice(lineStart);
      return { events, lastEventId, retryInterval };
    },
  };
};
