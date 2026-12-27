FROM ghcr.io/zeroclaw-labs/zeroclaw:v0.9.0@sha256:d3f567f253eb1de4dd89bc41730ff954f45958862c29465c21ec46d5c2387fd1 AS zeroclaw
FROM python:3.13-slim-trixie
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 participant && useradd --uid 1000 --gid 1000 --home-dir /data --no-create-home participant && mkdir /data && chown 1000:1000 /data
COPY --from=zeroclaw /usr/local/bin/zeroclaw /usr/local/bin/zeroclaw
WORKDIR /app
COPY monitor.py common.py media.py media_mcp.py config.toml.template SOUL.md /app/
ENV HOME=/data ZEROCLAW_DATA_DIR=/data/zeroclaw PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
USER 1000:1000
ENTRYPOINT ["python3","/app/monitor.py"]
