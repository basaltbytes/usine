FROM node:22-slim

WORKDIR /app
COPY --chown=node:node *.mjs ./

USER node
ENV NODE_ENV=production
EXPOSE 8080

CMD ["node", "index.mjs"]
