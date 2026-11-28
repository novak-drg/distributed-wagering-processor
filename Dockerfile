FROM oven/bun:1.4.4-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.4-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
# Bun runs the TypeScript sources directly and reads the decorator flags from tsconfig.json at runtime.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock tsconfig.json ./
COPY src ./src
# The command-line tools, run in the container with `docker compose exec app bun run <script>`.
COPY tools ./tools
COPY migrations ./migrations
USER bun
EXPOSE 3000
CMD ["bun", "run", "src/main.ts"]
