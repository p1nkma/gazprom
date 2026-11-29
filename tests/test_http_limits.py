import json
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock

from backend.http_limits import RequestLimit


class RequestLimitTests(IsolatedAsyncioTestCase):
    async def send_post(self, length, chunks):
        headers = [] if length is None else [(b"content-length", length)]
        scope = {"type": "http", "method": "POST", "headers": headers}
        receive = AsyncMock(side_effect=[
            {"type": "http.request", "body": chunk, "more_body": i + 1 < len(chunks)}
            for i, chunk in enumerate(chunks)
        ])
        send = AsyncMock()
        delivered = []

        async def app(scope, receive, send):
            delivered.append(await receive())
            await send({"type": "http.response.start", "status": 204, "headers": []})
            await send({"type": "http.response.body", "body": b""})

        await RequestLimit(app, limit=4)(scope, receive, send)
        start, end = [call.args[0] for call in send.await_args_list]
        return start["status"], end["body"], receive.await_count, delivered

    async def test_oversized_declaration_rejected_before_read(self):
        status, body, reads, delivered = await self.send_post(b"5", [])
        self.assertEqual(status, 413)
        self.assertEqual(json.loads(body)["code"], "request_too_large")
        self.assertEqual(reads, 0)
        self.assertEqual(delivered, [])

    async def test_limit_applies_to_actual_size_without_reliable_length(self):
        for length in (None, b"1"):
            with self.subTest(length=length):
                status, body, reads, delivered = await self.send_post(length, [b"abc", b"de"])
                self.assertEqual(status, 413)
                self.assertEqual(json.loads(body)["code"], "request_too_large")
                self.assertEqual(reads, 2)
                self.assertEqual(delivered, [])

    async def test_exact_limit_replays_complete_body(self):
        for length in (None, b"0004"):
            with self.subTest(length=length):
                status, _, reads, delivered = await self.send_post(length, [b"ab", b"cd"])
                self.assertEqual(status, 204)
                self.assertEqual(reads, 2)
                self.assertEqual(delivered, [
                    {"type": "http.request", "body": b"abcd", "more_body": False}
                ])
