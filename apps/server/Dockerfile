FROM node:24.23.0-bookworm
WORKDIR /srv/tongqi
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY packages/protocol ./packages/protocol
COPY packages/coordination ./packages/coordination
COPY packages/database ./packages/database
COPY packages/mcp ./packages/mcp
COPY packages/github ./packages/github
COPY apps/server ./apps/server
RUN chmod -R a+rX apps packages package*.json
USER node
CMD ["node", "apps/server/main.ts"]
