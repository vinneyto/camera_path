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

FROM python:3.12-slim-bookworm AS runtime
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
