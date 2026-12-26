FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /adunanza .
FROM alpine:latest
RUN adduser -D -u 10001 adunanza && mkdir /data && chown adunanza /data
COPY --from=build /adunanza /usr/local/bin/adunanza
USER adunanza
ENV ADUNANZA_DATA=/data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q -O /dev/null http://127.0.0.1:8080/health || exit 1
ENTRYPOINT ["/usr/local/bin/adunanza"]
