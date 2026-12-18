FROM node:24-bookworm-slim AS runtime
WORKDIR /repo
COPY package.json ./
COPY scripts/build-dsh-runtime.cjs scripts/dsh-tar.cjs ./scripts/
COPY scripts/dsh-patches ./scripts/dsh-patches
RUN node scripts/build-dsh-runtime.cjs linux-x64

FROM node:24-bookworm-slim AS build
WORKDIR /repo/apps/web
COPY apps/web/package*.json ./
RUN npm ci
COPY apps/web/tsconfig.json apps/web/contract.ts apps/web/renderer.ts apps/web/officeDocument.ts apps/web/uiPlugins.ts ./
COPY apps/web/api ./api
COPY apps/web/ui ./ui
COPY src /repo/src
RUN npm run build

FROM node:24-bookworm-slim AS control
COPY --from=build /repo/apps/web/dist/control.mjs /app/control.mjs
COPY --from=build /repo/apps/web/dist/center.* /app/
COPY apps/web/api/media/LICENSE.dsh-media-gen /app/licenses/
USER node
EXPOSE 8080
ENTRYPOINT ["node","/app/control.mjs"]

FROM node:24-bookworm-slim AS backend
ENV HOST=0.0.0.0 DATA_DIR=/data DSH_RUNTIME=/opt/dsh HOME=/data
RUN mkdir /data && chown node:node /data
COPY --from=runtime /repo/vendor/dsh-runtime/linux-x64 /opt/dsh
COPY dsh-bundles/lobsterai-host /opt/dsh/lobsterai-host
COPY --from=build /repo/apps/web/dist/server.mjs /app/server.mjs
USER node
EXPOSE 8080
CMD ["node","/app/server.mjs"]

FROM node:24-bookworm-slim AS web-source
WORKDIR /repo
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY patches ./patches
RUN npm run postinstall
COPY tsconfig.json tsconfig.node.json postcss.config.js tailwind.config.js vite.web.config.ts index.html ./
COPY src ./src
COPY web ./web
COPY public ./public
COPY apps/web/contract.ts apps/web/renderer.ts apps/web/uiPlugins.ts ./apps/web/
COPY apps/web/api/modelGateway.ts ./apps/web/api/
COPY apps/web/ui/submission.ts ./apps/web/ui/

FROM web-source AS local-build
RUN npm run web:build && \
    node_modules/.bin/esbuild src/web/migration/cli.ts --platform=node --target=node24 --bundle --format=cjs --outfile=dist-web/migrate.cjs --external:better-sqlite3 --external:electron && \
    node_modules/.bin/esbuild @larksuiteoapi/node-sdk --platform=node --bundle --format=cjs --outfile=dist-web/node_modules/@larksuiteoapi/node-sdk/index.js

FROM node:24-bookworm-slim AS managed
WORKDIR /repo
ENV HOME=/data LOBSTER_WEB_MANAGED=1 LOBSTER_WEB_HOME=/data/local-web LOBSTER_WEB_DISK=/data/workspace LOBSTER_WEB_PORT=5180
RUN mkdir /data && chown node:node /data
COPY package.json ./
COPY scripts/dsh-patches ./scripts/dsh-patches
COPY --from=runtime /repo/vendor/dsh-runtime/linux-x64 ./vendor/dsh-runtime/current
COPY dsh-bundles/lobsterai-host ./dsh-bundles/lobsterai-host
COPY dsh-bundles/lobsterai-channels ./dsh-bundles/lobsterai-channels
COPY SKILLs ./SKILLs
COPY --from=local-build /repo/node_modules/better-sqlite3 ./node_modules/better-sqlite3
COPY --from=local-build /repo/node_modules/playwright-core ./node_modules/playwright-core
COPY --from=local-build /repo/node_modules/@napi-rs ./node_modules/@napi-rs
COPY --from=local-build /repo/dist-web ./dist-web
USER node
EXPOSE 5180
CMD ["node","dist-web/agent.cjs"]

FROM web-source AS renderer
RUN npm run web:enterprise

FROM nginxinc/nginx-unprivileged:stable-alpine AS frontend
COPY apps/web/deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=renderer /repo/dist-web/enterprise/ /usr/share/nginx/html/
COPY --from=build /repo/apps/web/dist/app.* /usr/share/nginx/html/
EXPOSE 8080
