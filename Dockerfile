ARG NODE_VERSION=24.22.1-alpine3.23

# Base
FROM node:${NODE_VERSION} AS base
RUN mkdir -p /mustachebash
WORKDIR /mustachebash
COPY --chmod=0644 package.json package-lock.json ./

# Build dependencies
FROM base AS build-deps
# https://docs.docker.com/build/guide/mounts/
RUN --mount=type=cache,target=/root/.npm \
	npm ci

# Build
FROM build-deps AS build
# https://docs.docker.com/build/guide/mounts/
RUN --mount=type=cache,target=/root/.npm \
	--mount=type=bind,source=tsconfig.json,target=tsconfig.json \
	--mount=type=bind,source=lib,target=lib \
	npm run build

# Production
FROM base AS production
ENV NODE_ENV=production
# https://docs.docker.com/build/guide/mounts/
RUN --mount=type=cache,target=/root/.npm \
	npm ci
USER node
COPY --from=build /mustachebash/dist ./dist
EXPOSE 4000
CMD ["npm", "--silent", "--no-update-notifier", "start"]
