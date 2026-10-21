FROM apify/actor-node-playwright-chrome:22

COPY --chown=myuser:myuser package*.json ./

RUN npm --quiet set progress=false \
    && npm install --omit=dev \
    && node -e "import('impit').then(m => console.log('impit OK:', Object.keys(m)))" \
    && echo "Installed NPM packages:" \
    && (npm list --omit=dev --all || true) \
    && echo "Node.js version:" \
    && node --version \
    && echo "NPM version:" \
    && npm --version \
    && rm -r ~/.npm

COPY --chown=myuser:myuser . ./

CMD ["sh", "-c", "if [ -z \"$DISPLAY\" ] && command -v xvfb-run >/dev/null 2>&1; then exec xvfb-run -a --server-args='-screen 0 1920x1080x24' npm start --silent; else exec npm start --silent; fi"]
