FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

WORKDIR /app
COPY --chown=node:node *.mjs ./

USER node
ENV NODE_ENV=production
EXPOSE 8080

CMD ["node", "index.mjs"]
