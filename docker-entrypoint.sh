#!/bin/sh

# Start backend server with Node.js
echo "Starting Activepieces backend server..."

# Try main.js first (as per build config), fallback to main.cjs
if [ -f "dist/packages/server/api/main.js" ]; then
    exec node --enable-source-maps dist/packages/server/api/main.js
elif [ -f "dist/packages/server/api/main.cjs" ]; then
    exec node --enable-source-maps dist/packages/server/api/main.cjs
else
    echo "ERROR: Could not find main.js or main.cjs in dist/packages/server/api/"
    ls -la dist/packages/server/api/
    exit 1
fi
