from collections.abc import Awaitable, Callable

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send


class RequestLimit:
    def __init__(
        self,
        app: ASGIApp,
        limit: int,
        authenticate: Callable[[Request], Awaitable[JSONResponse | None]] | None = None,
    ):
        self.app = app
        self.limit = limit
        self.authenticate = authenticate

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        request = Request(scope)
        if self.authenticate and (denied := await self.authenticate(request)):
            await denied(scope, receive, send)
            return
        if scope["method"] != "POST":
            await self.app(scope, receive, send)
            return
        buffered = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            if len(buffered) + len(message.get("body", b"")) > self.limit:
                await JSONResponse(
                    {
                        "code": "request_too_large",
                        "message": "Превышен лимит тела запроса",
                        "details": None,
                    },
                    status_code=413,
                )(scope, receive, send)
                return
            buffered.extend(message.get("body", b""))
            if not message.get("more_body"):
                break
        body = bytes(buffered)
        pending = True

        async def replay() -> Message:
            nonlocal pending
            if pending:
                pending = False
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        await self.app(scope, replay, send)
