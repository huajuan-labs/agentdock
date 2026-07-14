FROM node:24

WORKDIR /app

# Install Docker CLI for Runner management
# Use mirrors for faster download in China
RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl gnupg \
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://mirrors.aliyun.com/docker-ce/linux/debian/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg \
    && chmod a+r /etc/apt/keyrings/docker.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://mirrors.aliyun.com/docker-ce/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends docker-ce-cli \
    && rm -rf /var/lib/apt/lists/*

# Use China npm mirror
RUN npm config set registry https://registry.npmmirror.com

RUN useradd -m -u 10001 appuser

COPY package.json package-lock.json* ./
RUN npm install --legacy-peer-deps

COPY server/ ./server/
COPY web/ ./web/
COPY system-skills/ ./system-skills/
COPY tsconfig.json ./
COPY .env ./

RUN mkdir -p data workspace && chown -R appuser:appuser /app

USER appuser

EXPOSE 3210

CMD ["node", "--import", "tsx", "server/index.ts"]
