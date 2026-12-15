from app import create_app
from app.main import app as vercel_app


def test_vercel_entrypoint_exports_flask_app():
    response = vercel_app.test_client().get("/health")

    assert response.status_code == 200


def test_health_returns_status_and_configured_version(client):
    response = client.get("/health")

    assert response.status_code == 200
    assert response.get_json() == {"status": "ok", "version": "test"}


def test_health_uses_app_version_environment_variable(monkeypatch):
    monkeypatch.setenv("APP_VERSION", "sha-1234")
    client = create_app().test_client()

    assert client.get("/health").get_json() == {
        "status": "ok",
        "version": "sha-1234",
    }


def test_health_defaults_to_dev_version(monkeypatch):
    monkeypatch.delenv("APP_VERSION", raising=False)
    client = create_app().test_client()

    assert client.get("/health").get_json()["version"] == "dev"


def test_items_returns_a_json_list(client):
    response = client.get("/items")

    assert response.status_code == 200
    assert response.is_json
    assert response.get_json() == [
        {"id": 1, "name": "notebook"},
        {"id": 2, "name": "pen"},
    ]


def test_metrics_include_request_error_and_latency_data(client):
    assert client.get("/items").status_code == 200
    assert client.get("/missing").status_code == 404

    response = client.get("/metrics")
    metrics = response.get_data(as_text=True)

    assert response.status_code == 200
    assert "http_requests_total" in metrics
    assert 'endpoint="items",method="GET"} 1.0' in metrics
    assert "http_errors_total" in metrics
    assert 'endpoint="not_found",method="GET",status="404"} 1.0' in metrics
    assert "http_request_duration_seconds_count" in metrics
    assert 'endpoint="items",method="GET"} 1.0' in metrics
