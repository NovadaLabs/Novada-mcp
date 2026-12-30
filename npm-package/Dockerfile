FROM node:20-slim
WORKDIR /app
COPY package*.json ./
# --ignore-scripts: the package's "prepare" script runs the build, and the sources are not copied yet.
RUN npm ci --ignore-scripts
COPY tsconfig.json server.json ./
COPY scripts/gen-server-json.mjs ./scripts/gen-server-json.mjs
COPY src/ ./src/
RUN npm run build
ENV NODE_ENV=production
CMD ["node", "build/index.js"]
