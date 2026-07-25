FROM node:24-alpine

WORKDIR /app

COPY package.json ./
RUN npm install

COPY . .

USER node
EXPOSE 3000

CMD ["node", "--watch", "src/server.js"]
