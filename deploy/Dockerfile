FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY src/ ./src/
COPY public/ ./public/
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
ENV NODE_ENV=production
CMD ["node", "-e", "throw new Error('Select an explicit StarClub service start command')"]
