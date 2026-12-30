# The ghostdev relay. Build it from this folder: docker build -t ghostdev-relay relay/
# It speaks plain http on 8787: put TLS in front (docker-compose.yml here does, with Caddy).
FROM node:24-alpine
WORKDIR /relay
COPY package.json server.js ws.js ./
COPY shell ./shell
ENV NODE_ENV=production RELAY_BIND=0.0.0.0 RELAY_PORT=8787
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.RELAY_PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server.js"]
