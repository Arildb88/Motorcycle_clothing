# syntax=docker/dockerfile:1
FROM node:22-alpine AS build
# Prisma must detect OpenSSL before npm install generates/downloads its engines.
RUN apk add --no-cache openssl
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY prisma ./prisma
# Generate does not connect. These are local placeholders so Prisma 5.22 can read the datasource env vars.
ENV DATABASE_URL="postgresql://motorcycle:motorcycle@localhost:5432/motorcycle"
ENV DIRECT_URL="postgresql://motorcycle:motorcycle@localhost:5432/motorcycle"
RUN npx prisma generate
COPY . .
RUN npm run build

FROM node:22-alpine
# Match the OpenSSL runtime used when Prisma engines were generated above.
RUN apk add --no-cache openssl
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package*.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
EXPOSE 3000
# Startup applies migrations, so the container must receive DIRECT_URL on port 5432
# (session or direct). Do not point it at a transaction pooler.
# The build placeholders above are local only.
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/main.js"]
