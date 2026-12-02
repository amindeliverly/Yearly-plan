# Debian-based (node:20-slim) rather than alpine: Prisma's engines need glibc +
# OpenSSL 3, which alpine/musl does not provide cleanly.
FROM node:20-slim AS builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci
COPY . .
RUN npx prisma generate
RUN npm run build

FROM node:20-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
# openssl/ca-certificates: Prisma. google-chrome-stable + xvfb: the "Change primary
# domain" browser automation (no Google API exists for it). Google blocks headless
# sign-in, so the worker runs Chrome headed under a virtual X display (Xvfb).
RUN apt-get update && apt-get install -y --no-install-recommends \
      openssl ca-certificates wget gnupg xvfb xauth fonts-liberation \
    && wget -q -O /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
    && apt-get install -y --no-install-recommends /tmp/chrome.deb \
    && rm -f /tmp/chrome.deb \
    && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY run-workers.sh ./run-workers.sh
# Persistent browser profiles (cookie reuse) + debug screenshots
RUN mkdir -p /app/.pd-profiles /app/.pd-shots
EXPOSE 3000
CMD ["node", "dist/index.js"]
