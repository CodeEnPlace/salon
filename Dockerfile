FROM node:22-bookworm-slim

# better-sqlite3 ships prebuilds, but keep a toolchain around so a miss builds
# from source rather than failing the deploy.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

# Static musl build: no runtime deps. One container, two processes — the shim
# spawns and supervises this.
ADD https://forgejo.ellis.link/continuwuation/continuwuity/releases/download/v26.7.2/conduwuit-linux-static-amd64 /usr/local/bin/continuwuity
RUN chmod +x /usr/local/bin/continuwuity

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY bin ./bin

# No .git in the image, so the hash has to be handed in at build time.
ARG SALON_COMMIT=""
ENV SALON_COMMIT=$SALON_COMMIT

ENV NODE_ENV=production PORT=8080 SALON_DATA=/data CONTINUWUITY_BIN=/usr/local/bin/continuwuity
EXPOSE 8080

CMD ["node", "src/main.js"]
