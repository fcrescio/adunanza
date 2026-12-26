FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /adunanza .
FROM alpine:latest
LABEL org.opencontainers.image.source="https://github.com/fcrescio/adunanza" \
      org.opencontainers.image.licenses="GPL-3.0-or-later"
RUN adduser -D -u 10001 adunanza && mkdir /data && chown adunanza /data
COPY --from=build /adunanza /usr/local/bin/adunanza
COPY LICENSE /usr/share/licenses/adunanza/LICENSE
COPY licenses/ /usr/share/licenses/adunanza/third-party/
COPY static/htmx.LICENSE /usr/share/licenses/adunanza/third-party/htmx.LICENSE
USER adunanza
ENV ADUNANZA_DATA=/data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q -O /dev/null http://127.0.0.1:8080/health || exit 1
ENTRYPOINT ["/usr/local/bin/adunanza"]
