FROM node:24.23.0-bookworm
WORKDIR /workspace/apps/web
ENV NEXT_TELEMETRY_DISABLED=1
COPY apps/web/package.json apps/web/package-lock.json ./
RUN npm ci --no-audit --no-fund && npm cache clean --force
COPY packages/protocol /workspace/packages/protocol
COPY apps/web ./
RUN npm run build && npm prune --omit=dev --no-audit --no-fund && \
    chmod -R a+rX package.json next.config.mjs server.mjs .next
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000 TONGQI_API_ORIGIN=http://server:8787
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
