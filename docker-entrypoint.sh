#!/bin/sh
set -e

# If Docker socket exists, make it accessible to appuser
if [ -S /var/run/docker.sock ]; then
  # Get socket GID and add appuser to that group
  SOCKET_GID=$(stat -c '%g' /var/run/docker.sock 2>/dev/null || echo "")
  if [ -n "$SOCKET_GID" ]; then
    # Check if a group with this GID already exists
    EXISTING=$(getent group "$SOCKET_GID" 2>/dev/null | cut -d: -f1)
    if [ -n "$EXISTING" ]; then
      usermod -aG "$EXISTING" appuser 2>/dev/null || true
    else
      groupmod -g "$SOCKET_GID" docker 2>/dev/null || true
      usermod -aG docker appuser 2>/dev/null || true
    fi
  fi
fi

# Run the main process as appuser
exec gosu appuser "$@"
