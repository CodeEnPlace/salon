FROM node:22-bookworm-slim

# better-sqlite3 ships prebuilds, but keep a toolchain around so a miss builds
# from source rather than failing the deploy.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY bin ./bin
COPY public ./public

ENV NODE_ENV=production PORT=8080 SALON_DB=/data/salon.sqlite
EXPOSE 8080

CMD ["node", "src/main.js"]
