# For the docker-compose production path (not built/verified in this build).
FROM node:24-alpine
WORKDIR /app
COPY package.json server.js ./
COPY src ./src
COPY public ./public
EXPOSE 8787
CMD ["node", "server.js"]
