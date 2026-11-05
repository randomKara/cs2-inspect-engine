# Screenshot and file service. Build from the repository root:
#   docker build -f shot/Dockerfile -t skin-engine-shot .
# Run with the assets mounted (and the GPU, see shot/run.sh):
#   docker run -p 8080:8080 -v $PWD/assets:/assets:ro skin-engine-shot
FROM mcr.microsoft.com/playwright:v1.47.0-noble
WORKDIR /app
COPY shot/package.json shot/
RUN cd shot && npm install --omit=dev --no-audit --no-fund
# the engine's modules are ES modules (the server imports viewer/backgrounds.js)
COPY package.json .
COPY core core
COPY render render
COPY viewer viewer
COPY examples examples
COPY preview preview
COPY shot/server.js shot/page.html shot/
RUN mkdir /cache && chown pwuser /cache
ENV ASSETS_DIR=/assets CACHE_DIR=/cache PORT=8080
EXPOSE 8080
USER pwuser
CMD ["node", "shot/server.js"]
