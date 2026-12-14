# Build the account-aware relay entry point without desktop or Harnesses.
# At runtime it needs FABRIC_ACCOUNT_FILE pointing at a provisioned database;
# deploy/compose/control.yaml is the documented deployment path.
FROM node:24-alpine AS build
WORKDIR /src
RUN npm install --no-audit --no-fund --no-save esbuild@0.28.2 ws@8.22.0
COPY packages/server/src/remote/ ./remote/
RUN ./node_modules/.bin/esbuild remote/main.ts --bundle --platform=node --format=esm --packages=external --outfile=/src/relay.mjs

FROM node:24-alpine
WORKDIR /app
COPY --from=build /src/relay.mjs ./
COPY --from=build /src/node_modules/ws ./node_modules/ws
ENV FABRIC_RELAY_BIND=0.0.0.0 FABRIC_RELAY_PORT=8787
USER node
EXPOSE 8787
ENTRYPOINT ["node", "/app/relay.mjs"]
