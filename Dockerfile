# ==============================================================================
# Stage 1: Build TypeScript backend
# ==============================================================================
FROM node:22-alpine AS builder

WORKDIR /app

# Copy package manifests first for better layer caching
COPY package*.json ./
RUN npm ci --ignore-scripts

# Copy TypeScript config and source code, then compile
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ==============================================================================
# Stage 2: Production runtime
# ==============================================================================
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production

# Install production dependencies only (skip postinstall tsc)
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Copy compiled JS, static assets (fonts/templates), and prepare uploads dir
COPY --from=builder /app/build ./build
COPY assets ./assets
RUN mkdir -p /app/uploads && chown -R node:node /app

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://localhost:3000/health || exit 1

CMD ["node", "build/index.js"]
