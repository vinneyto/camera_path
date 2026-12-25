# syntax=docker/dockerfile:1
FROM python:3.12-slim-bookworm AS build
COPY --from=ghcr.io/astral-sh/uv:0.10.3 /uv /usr/local/bin/uv
ENV UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=copy
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --extra aws --no-install-project
COPY README.md ./
COPY src/ ./src/
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --extra aws --no-editable

FROM python:3.12-slim-bookworm AS app-runtime
WORKDIR /app
ENV PATH=/app/.venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    CAMERA_PATH_DATABASE_URL=sqlite+aiosqlite:////data/camera_path.sqlite3 \
    CAMERA_PATH_LIBRARY_DIRECTORY=/data/library
RUN groupadd --gid 10001 camera-path \
    && useradd --uid 10001 --gid 10001 --create-home camera-path \
    && install -d -o camera-path -g camera-path /data /data/library
COPY --from=build /app/.venv/ /app/.venv/
COPY --chmod=644 alembic.ini ./
COPY --chmod=u=rwX,go=rX alembic/ ./alembic/
USER camera-path
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s CMD ["python", "-c", "from urllib.request import urlopen; urlopen('http://127.0.0.1:8000/health', timeout=4).close()"]
CMD ["uvicorn", "camera_path.api:app", "--host", "0.0.0.0", "--port", "8000", "--no-proxy-headers"]

# The named context is needed only for the explicitly selected variant.
FROM python:3.14.9-slim-bookworm@sha256:945c2676dc2b18e0c1f16879244122c57c0ffede60006bf3df159c507a31bcae AS hermes-python
FROM ghcr.io/astral-sh/uv:0.11.7@sha256:240fb85ab0f263ef12f492d8476aa3a2e4e1e333f7d67fbdd923d00a506a516a AS hermes-uv

FROM app-runtime AS hermes-comment
USER root
COPY --from=hermes-python /usr/local/ /opt/hermes-python/
COPY --from=hermes_comment --chmod=644 containment.py launch.py provider_delivery.py worker_lifetime.py profile.json runtime.lock /opt/hermes-comment/
RUN --mount=from=hermes-uv,source=/uv,target=/usr/local/bin/uv \
    --mount=from=hermes_comment,source=install-runtime.sh,target=/opt/hermes-comment/install-runtime.sh \
    --mount=type=cache,target=/root/.cache/uv \
    apt-get update && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/* \
    && UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=copy \
       bash /opt/hermes-comment/install-runtime.sh /opt/hermes-runtime /opt/hermes-python/bin/python3.14 \
    && test ! -e /opt/hermes-runtime/.env && test ! -L /opt/hermes-runtime/.env \
    && chmod -R a+rX,go-w /opt/hermes-runtime
# The multi-file COPY's numeric mode also applies to the destination directory.
RUN chmod 0755 /opt/hermes-comment
ENV CAMERA_PATH_HERMES_COMMENT_RUNTIME_DIR=/opt/hermes-runtime \
    CAMERA_PATH_HERMES_COMMENT_INTEGRATION_DIR=/opt/hermes-comment
USER camera-path

# Preserve the existing backend-only build context, command and published image.
FROM app-runtime AS runtime
