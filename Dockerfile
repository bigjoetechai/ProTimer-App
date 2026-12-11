# Multi-stage Dockerfile for Google Cloud Run (ProTimer Real-Time Remote Live Viewer & Relay)
# Skips Electron desktop binaries so the image builds fast and stays well within Cloud Run's Always Free tier.

FROM node:20-alpine AS builder
WORKDIR /app

ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1

COPY package.json ./
RUN npm install --legacy-peer-deps --ignore-scripts

COPY . .
RUN npm run build

FROM node:20-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1

COPY package.json ./
RUN npm install --legacy-peer-deps --omit=dev --ignore-scripts && npm install --no-save tsx

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server.ts ./server.ts
COPY --from=builder /app/server ./server

EXPOSE 8080
CMD ["npx", "tsx", "server.ts"]
