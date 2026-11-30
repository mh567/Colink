"""Avoid returning request data on routes that receive private material."""

from collections.abc import Callable, Coroutine
from typing import Any

from fastapi import Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute

from octop.i18n import tr
from octop.infra.utils.locale import resolve_locale, resolve_request_locale


class PrivateBodyRoute(APIRoute):
    validation_message_key = "private_requests.invalid_body"

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()

        async def redact_validation_error(request: Request) -> Response:
            try:
                return await handler(request)
            except RequestValidationError:
                user = getattr(request.state, "octop_user", None)
                locale = resolve_locale(
                    user_locale=user.locale if user else None,
                    explicit=resolve_request_locale(request),
                )
                message = tr(self.validation_message_key, locale)
                raise RequestValidationError(
                    [{"type": "value_error", "loc": ["body"], "msg": message}]
                ) from None

        return redact_validation_error
