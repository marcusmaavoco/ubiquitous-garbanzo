# syntax=docker/dockerfile:1
# Ubiquitous Garbanzo web server. No dependencies to install: the image only
# needs Node and the app's own files.
FROM node:24-alpine

LABEL org.opencontainers.image.title="Ubiquitous Garbanzo" \
      org.opencontainers.image.description="Sort images and videos into folders by swiping" \
      org.opencontainers.image.source="https://github.com/marcusmaavoco/ubiquitous-garbanzo" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    MEDIA_DIR=/media

WORKDIR /app
COPY package.json server.js ./
COPY lib ./lib
COPY public ./public

RUN mkdir -p /media && chown node:node /media
USER node
VOLUME ["/media"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" >/dev/null || exit 1

CMD ["node", "server.js"]
