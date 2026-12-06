FROM golang:1.25-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 go build -trimpath -o /fztg-server ./cmd/server

FROM alpine:3.22
RUN apk add --no-cache font-dejavu ca-certificates
COPY --from=build /fztg-server /usr/local/bin/
USER nobody
ENTRYPOINT ["fztg-server"]
