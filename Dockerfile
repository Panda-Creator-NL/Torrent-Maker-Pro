FROM node:22-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY . .

RUN mkdir -p /data /storage

EXPOSE 8080

CMD ["node", "server.js"]