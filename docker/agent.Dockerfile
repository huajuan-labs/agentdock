# Myclaw Agent Container Image
# Used for user isolation - each user gets their own container

FROM python:3.11-slim

# Install essential tools
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    git \
    vim \
    jq \
    && rm -rf /var/lib/apt/lists/*

# Install Node.js (for agent tools that need it)
RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

# Create workspace directory
RUN mkdir -p /workspace
WORKDIR /workspace

# Default command (keep container running)
CMD ["tail", "-f", "/dev/null"]
