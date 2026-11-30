# Docker cho server Cờ Tướng (Node.js ESM).
#   - target "dev"  : dùng với docker-compose.yml (mã nguồn mount từ máy, tự khởi động lại khi sửa file).
#   - target "prod" : image chạy thật (mặc định, là stage cuối).
# Binary Pikafish bản Linux nằm sẵn ở engines/pikafish-linux/ (đã commit), chạy được trên image Debian này.

FROM node:22-bookworm-slim AS base
WORKDIR /app
ENV NODE_ENV=production

# ---------------------------------------------------------------- dev
FROM base AS dev
ENV NODE_ENV=development
COPY package.json package-lock.json* ./
RUN npm install
# Mã nguồn được mount bằng docker-compose; COPY để image vẫn tự chạy được khi không mount.
COPY . .
EXPOSE 3000
CMD ["node", "--watch", "src/index.js"]

# ---------------------------------------------------------------- prod
FROM base AS prod
COPY package.json package-lock.json* ./
RUN npm install --omit=dev && npm cache clean --force
COPY . .
RUN chmod +x engines/pikafish-linux/Pikafish-Linux-x86-64-universal 2>/dev/null || true
USER node
EXPOSE 3000
# Cấu hình lấy từ biến môi trường (không đóng .env vào image).
CMD ["node", "src/index.js"]
