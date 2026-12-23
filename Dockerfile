# Use official Node.js image
FROM node:20-alpine

# Create app directory
WORKDIR /usr/src/app

# Install curl for debugging (optional, but recommended)
RUN apk add --no-cache curl bash

# Install app dependencies
COPY package*.json ./
RUN npm install --production

# Bundle app source
COPY . .

# Expose the correct port that the app uses
EXPOSE 3000

# Command to run the app
CMD ["node", "server.js"]
