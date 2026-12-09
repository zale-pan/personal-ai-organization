export interface SseEventFrame {
  event: string;
  data: string;
}

export interface ConnectSseOptions {
  url?: string;
  token: string;
  onEvent: (frame: SseEventFrame) => void;
  onStatusChange?: (connected: boolean) => void;
  initialRetryMs?: number;
  maxRetryMs?: number;
}

function parseSseFrames(
  buffer: string,
  emit: (frame: SseEventFrame) => void,
): string {
  const normalized = buffer.replace(/\r\n/g, "\n");
  let remainder = normalized;
  while (true) {
    const boundary = remainder.indexOf("\n\n");
    if (boundary === -1) break;
    const rawFrame = remainder.slice(0, boundary);
    remainder = remainder.slice(boundary + 2);
    if (!rawFrame.trim()) continue;

    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of rawFrame.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const colonIdx = line.indexOf(":");
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") {
        eventName = value || "message";
      } else if (field === "data") {
        dataLines.push(value);
      }
    }
    if (dataLines.length > 0 || eventName !== "message") {
      emit({ event: eventName, data: dataLines.join("\n") });
    }
  }
  return remainder;
}

export function connectSse(options: ConnectSseOptions): () => void {
  const url = options.url ?? "/api/events";
  const initialRetryMs = options.initialRetryMs ?? 500;
  const maxRetryMs = options.maxRetryMs ?? 5000;
  const controller = new AbortController();
  let retryMs = initialRetryMs;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let connected = false;

  const setConnected = (next: boolean) => {
    if (connected === next) return;
    connected = next;
    options.onStatusChange?.(next);
  };

  const scheduleReconnect = () => {
    if (controller.signal.aborted) return;
    const delay = retryMs;
    retryMs = Math.min(retryMs * 2, maxRetryMs);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void run();
    }, delay);
  };

  const run = async (): Promise<void> => {
    if (controller.signal.aborted) return;
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "x-pa-token": options.token,
          accept: "text/event-stream",
        },
        cache: "no-store",
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        setConnected(false);
        return;
      }

      if (!response.ok || !response.body) {
        setConnected(false);
        scheduleReconnect();
        return;
      }

      retryMs = initialRetryMs;
      setConnected(true);

      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";

      while (!controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          buffer += decoder.decode(value, { stream: true });
          buffer = parseSseFrames(buffer, options.onEvent);
        }
      }

      const trailing = decoder.decode();
      if (trailing) {
        buffer += trailing;
        parseSseFrames(`${buffer}\n\n`, options.onEvent);
      }

      setConnected(false);
      scheduleReconnect();
    } catch {
      setConnected(false);
      if (!controller.signal.aborted) {
        scheduleReconnect();
      }
    }
  };

  void run();

  return () => {
    controller.abort();
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    setConnected(false);
  };
}
