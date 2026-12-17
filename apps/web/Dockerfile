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

FROM node:24-bookworm-slim AS renderer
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
COPY apps/web/ui/submission.ts ./apps/web/ui/
RUN npm run web:enterprise

FROM nginxinc/nginx-unprivileged:stable-alpine AS frontend
COPY apps/web/deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=renderer /repo/dist-web/enterprise/ /usr/share/nginx/html/
COPY --from=build /repo/apps/web/dist/app.* /usr/share/nginx/html/
EXPOSE 8080
