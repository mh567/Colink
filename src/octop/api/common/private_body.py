"""Avoid returning request data on routes that receive private material."""

from collections.abc import Callable, Coroutine
from typing import Any

from fastapi import Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute


class PrivateBodyRoute(APIRoute):
    validation_message = "Invalid request body"

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()

        async def redact_validation_error(request: Request) -> Response:
            try:
                return await handler(request)
            except RequestValidationError:
                raise RequestValidationError(
                    [{"type": "value_error", "loc": ["body"], "msg": self.validation_message}]
                ) from None

        return redact_validation_error
