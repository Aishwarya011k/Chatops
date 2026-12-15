FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    AUDIT_DB_PATH=/data/bridge.sqlite3 \
    AUDIT_LOG_PATH=/data/audit.log \
    PRODUCTION_TAG_FILE=/data/production/last_deployed_tag

WORKDIR /srv/bridge

RUN groupadd --gid 10001 bridgeuser \
    && useradd --uid 10001 --gid bridgeuser --create-home bridgeuser \
    && mkdir -p /data \
    && chown bridgeuser:bridgeuser /data

COPY bridge/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY bridge ./bridge

USER 10001:10001
EXPOSE 8080

CMD ["gunicorn", "--bind=0.0.0.0:8080", "--workers=2", "--threads=4", "--timeout=30", "--access-logfile=-", "--error-logfile=-", "bridge.app:create_app()"]
