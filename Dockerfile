# syntax=docker/dockerfile:1

# Builder image is overridable, e.g. when Docker Hub rate-limits:
#   docker build --build-arg RUST_IMAGE=public.ecr.aws/docker/library/rust:1-bookworm .
ARG RUST_IMAGE=rust:1-bookworm

###############################################################################
# Stage 1 — build: compile the release binary (dashboard + SQLite are embedded).
###############################################################################
FROM ${RUST_IMAGE} AS build
WORKDIR /src

# cache dependencies separately from the app code
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs \
    && cargo build --release --locked \
    && rm -rf src target/release/deps/multipool* target/release/multipool

COPY src/ ./src/
COPY public/ ./public/
RUN cargo build --release --locked \
    && mkdir -p /out/data

###############################################################################
# Stage 2 — runtime: distroless (glibc, no shell), non-root, ~50 MB total.
###############################################################################
FROM gcr.io/distroless/cc-debian12:nonroot
ENV DB_PATH=/data/multipool.db \
    PORT=3600
WORKDIR /app
COPY --from=build /src/target/release/multipool /usr/local/bin/multipool
# /data = SQLite location, owned by nonroot so a fresh named volume is writable
COPY --from=build --chown=nonroot:nonroot /out/data /data
VOLUME /data
EXPOSE 3600
USER nonroot

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/usr/local/bin/multipool", "healthcheck"]

ENTRYPOINT ["/usr/local/bin/multipool"]
