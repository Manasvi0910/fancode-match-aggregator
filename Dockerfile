FROM oven/bun:1.1.27-alpine
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install
COPY tsconfig.json ./
COPY src ./src
RUN addgroup -g 1001 -S nodejs && adduser -S nodejs -u 1001 && chown -R nodejs:nodejs /app
USER nodejs
# Default process is the aggregator; compose overrides `command` for the other roles.
CMD ["bun", "run", "src/bin/start-aggregator.ts"]
