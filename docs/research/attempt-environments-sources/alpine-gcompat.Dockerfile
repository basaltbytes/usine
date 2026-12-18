# Alpine with the glibc compatibility layer and the C++ runtime, to see which
# glibc-linked tools then start on musl.
FROM alpine
RUN apk add --no-cache gcompat libstdc++ libgcc
