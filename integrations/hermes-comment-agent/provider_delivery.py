"""Bind a private graph receipt to a verified Chat Completions exchange."""

import json
import threading


def canonical(value):
    return json.dumps(value, allow_nan=False, sort_keys=True, separators=(",", ":"))


class GraphDelivery:
    def __init__(self, endpoint, model):
        self.endpoint = endpoint
        self.model = model
        self.lock = threading.Lock()
        self.graph = None
        self.request = None
        self.calls = {}

    def set_graph(self, call_id, content, receipt):
        self.graph = (call_id, content, receipt) if receipt else None
        self._reset_exchange()

    def _reset_exchange(self):
        self.request = None
        self.calls.clear()

    def begin_call(self):
        # Fail closed even if an alternate/non-HTTP SDK route does not run our hooks.
        with self.lock:
            self._reset_exchange()

    def on_request(self, request):
        with self.lock:
            self._reset_exchange()
            if self.graph is None:
                return
            call_id, graph, _ = self.graph
            if request.method == "POST" and request.url == self.endpoint:
                body = json.loads(request.content)
                tools = [
                    message.get("content")
                    for message in body.get("messages", [])
                    if message.get("role") == "tool" and message.get("tool_call_id") == call_id
                ]
                if (
                    call_id
                    and body.get("model") == self.model
                    and not body.get("stream")
                    and len(tools) == 1
                    and isinstance(tools[0], str)
                    and tools[0].strip() == graph.strip()
                ):
                    self.request = request
                    return
            # Do not leak a spill preview or permit recovery/compaction to run
            # a different request under the earlier graph's authorization.
            raise RuntimeError("Complete scene graph absent from the model request")

    def on_response(self, response):
        # Non-streaming Chat Completions ties a receipt to exact tool IDs and
        # arguments, not an outbound intent or a stream start.
        with self.lock:
            if response.request is not self.request or not response.is_success:
                return
        response.read()  # HTTPX caches this body for the OpenAI SDK's normal parsing.
        try:
            (choice,) = response.json()["choices"]
            if choice["finish_reason"] != "tool_calls":
                return
            tools = choice["message"]["tool_calls"]
            ids = [tool["id"] for tool in tools]
            if len(set(ids)) != len(ids):
                return
            calls = {
                tool["id"]: canonical(json.loads(tool["function"]["arguments"]))
                for tool in tools
                if tool["function"]["name"] == "create_proposal"
            }
        except (ValueError, KeyError, TypeError):
            return  # Unrecognised or malformed replies never grant a receipt.
        with self.lock:
            if response.request is self.request:
                self.calls = calls

    def take_receipt(self, call_id, args):
        if self.graph is None or self.calls.pop(call_id, None) != canonical(args):
            return None
        return self.graph[2]
