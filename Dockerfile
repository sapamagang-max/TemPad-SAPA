# Dockerfile Railway (Standalone Service: TemPad-SAPA Toko & AC/AM)
# Railway otomatis membaca Dockerfile ini dan menyuntikkan variabel PORT.

# ── Stage 1: Build Static Frontend TemPad-SAPA (Next.js -> out/) ──
FROM node:22-alpine AS tempad-builder
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# ── Stage 2: Build Rust Backend Binary (--release + layer cache dependencies) ──
FROM rust:slim-bookworm AS rust-builder
WORKDIR /src/backend
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config && rm -rf /var/lib/apt/lists/*

COPY backend-rust/Cargo.toml backend-rust/Cargo.lock* ./
RUN mkdir -p src && printf 'fn main() {}\n' > src/main.rs && cargo build --release && rm -rf src

COPY backend-rust/src ./src
RUN touch src/main.rs && cargo build --release

# ── Stage 3: Minimal Runtime Image (TANPA Node.js, ~25-40 MB RAM) ──
FROM debian:bookworm-slim AS runtime
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tzdata \
    && rm -rf /var/lib/apt/lists/*

ENV TZ=Asia/Jakarta
ENV APP_MODE=tempad
ENV TEMPAD_STATIC_DIR=/app/static/tempad
ENV RUST_LOG=sapa_backend=info,tower_http=warn

COPY --from=rust-builder /src/backend/target/release/sapa-backend /app/sapa-backend
COPY --from=tempad-builder /src/out /app/static/tempad

EXPOSE 8081
CMD ["/app/sapa-backend"]
