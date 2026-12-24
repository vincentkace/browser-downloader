FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=47821
ENV ALLOWED_REGISTRY_HOSTS=registry-1.docker.io,ghcr.io,quay.io,gcr.io,registry.k8s.io
ENV ALLOWED_AUTH_HOSTS=auth.docker.io
ENV API_REQUESTS_PER_MINUTE=60
ENV MAX_METADATA_BYTES_PER_HOUR=20971520
ENV MAX_METADATA_RESPONSE_BYTES=4194304
ENV MAX_CONFIG_BYTES=2097152
ENV MAX_RESOLVE_TOTAL_BYTES=8388608
COPY --from=build /app/dist ./dist
COPY --from=build /app/gateway ./gateway
USER node
EXPOSE 47821
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:47821/api/health || exit 1
CMD ["node", "gateway/server.mjs"]
