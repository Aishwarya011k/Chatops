import os
import time
from typing import Any

from flask import Flask, Response, g, jsonify, request
from prometheus_client import (
    CONTENT_TYPE_LATEST,
    CollectorRegistry,
    Counter,
    Histogram,
    generate_latest,
)


ITEMS = [
    {"id": 1, "name": "notebook"},
    {"id": 2, "name": "pen"},
]


def create_app(version: str | None = None) -> Flask:
    app = Flask(__name__)
    app.config["APP_VERSION"] = (
        version if version is not None else os.getenv("APP_VERSION", "dev")
    )

    registry = CollectorRegistry()
    request_count = Counter(
        "http_requests",
        "Number of HTTP requests handled by the application.",
        labelnames=("method", "endpoint"),
        registry=registry,
    )
    error_count = Counter(
        "http_errors",
        "Number of HTTP responses with an error status.",
        labelnames=("method", "endpoint", "status"),
        registry=registry,
    )
    request_latency = Histogram(
        "http_request_duration_seconds",
        "HTTP request latency in seconds.",
        labelnames=("method", "endpoint"),
        registry=registry,
    )
    app.extensions["prometheus_registry"] = registry

    @app.before_request
    def start_request_timer() -> None:
        g.request_started_at = time.perf_counter()

    @app.after_request
    def record_request_metrics(response: Response) -> Response:
        if request.endpoint != "metrics":
            method = request.method
            endpoint = request.endpoint or "not_found"
            elapsed = time.perf_counter() - g.request_started_at

            request_count.labels(method=method, endpoint=endpoint).inc()
            request_latency.labels(method=method, endpoint=endpoint).observe(elapsed)
            if response.status_code >= 400:
                error_count.labels(
                    method=method,
                    endpoint=endpoint,
                    status=str(response.status_code),
                ).inc()

        return response

    @app.get("/health")
    def health() -> Any:
        return jsonify(status="ok", version=app.config["APP_VERSION"])

    @app.get("/items")
    def items() -> Any:
        return jsonify(ITEMS)

    @app.get("/metrics")
    def metrics() -> Response:
        return Response(generate_latest(registry), mimetype=CONTENT_TYPE_LATEST)

    return app


app = create_app()
