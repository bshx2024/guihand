FROM node:22-slim

WORKDIR /app

# Copy manifests first for better layer caching.
# koffi ships prebuilt Linux binaries; native Windows UIA features run on Windows hosts.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY bin ./bin
COPY app ./app
COPY src ./src
COPY extension ./extension

CMD ["node", "bin/guihand.js"]
