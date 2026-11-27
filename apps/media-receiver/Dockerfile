# Build from the repository root:
#   docker build -f apps/media-receiver/Dockerfile .
# Override to use a registry mirror, e.g. --build-arg NODE_IMAGE=mirror.gcr.io/library/node:24-slim
ARG NODE_IMAGE=node:24-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/media-receiver/package.json apps/media-receiver/
# Optional extra CA (e.g. a corporate proxy) passed as a BuildKit secret; never stored in the image.
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm ci --workspace apps/media-receiver --include-workspace-root=false
COPY apps/media-receiver apps/media-receiver
RUN npm run build --workspace apps/media-receiver && npm prune --omit=dev --workspace apps/media-receiver

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=build /repo/node_modules node_modules
COPY --from=build /repo/apps/media-receiver/package.json apps/media-receiver/
COPY --from=build /repo/apps/media-receiver/dist apps/media-receiver/dist
COPY --from=build /repo/apps/media-receiver/vendor apps/media-receiver/vendor
COPY --from=build /repo/apps/media-receiver/proto apps/media-receiver/proto
USER node
EXPOSE 8080
CMD ["node", "--tls-min-v1.3", "--enable-source-maps", "apps/media-receiver/dist/index.js"]
