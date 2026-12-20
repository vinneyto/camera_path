import { parseCommentEvent } from "./parse-comment-event";

const MAX_RETRIES = 6;

export function subscribeToCommentEvents(
  url: string,
  {
    onOpen,
    onEvent,
  }: {
    onOpen: () => void;
    onEvent: (event: NonNullable<ReturnType<typeof parseCommentEvent>>) => void;
  },
) {
  let disposed = false;
  let socket: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;

  function connect() {
    if (disposed) return;
    retry = undefined;
    let stream: WebSocket;
    try {
      stream = new WebSocket(url);
    } catch {
      // A malformed URL/security exception is not a transient disconnect.
      return;
    }
    socket = stream;
    stream.onopen = () => {
      if (disposed || socket !== stream) return;
      retries = 0;
      onOpen();
    };
    stream.onmessage = ({ data }) => {
      if (disposed || socket !== stream) return;
      const event = parseCommentEvent(data);
      if (event) onEvent(event);
    };
    stream.onclose = ({ code }) => {
      // Native WebSocket reports transport failures through close after error.
      if (disposed || socket !== stream) return;
      socket = undefined;
      // Policy revocation is terminal. A rejected HTTP upgrade is opaque to
      // browser JS, so bound consecutive failures even on an opted-in host.
      if (code === 1008 || retries >= MAX_RETRIES) return;
      const retryDelay = Math.min(1000 * 2 ** retries, 30_000);
      retries++;
      retry = setTimeout(connect, retryDelay * (0.5 + Math.random() / 2));
    };
  }

  connect();
  return () => {
    disposed = true;
    clearTimeout(retry);
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
      socket = undefined;
    }
  };
}
