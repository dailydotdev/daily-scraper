FROM node:24-bookworm-slim

RUN mkdir -p /opt/app
WORKDIR /opt/app

# Install latest chrome dev package and fonts to support major charsets (Chinese, Japanese, Arabic, Hebrew, Thai and a few others)
# Note: this installs the necessary libs to make the bundled version of Chromium that Puppeteer
# installs, work.
RUN apt-get update \
    && apt-get install -y wget gnupg \
    && wget -q -O - https://dl-ssl.google.com/linux/linux_signing_key.pub | apt-key add - \
    && sh -c 'echo "deb [arch=amd64] http://dl.google.com/linux/chrome/deb/ stable main" >> /etc/apt/sources.list.d/google.list' \
    && apt-get update \
    && apt-get install -y google-chrome-stable fonts-roboto fonts-noto fonts-noto-color-emoji libxss1 unzip tini \
      --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

# Add user so we don't need --no-sandbox.
RUN groupadd -r pptruser && useradd -r -g pptruser -G audio,video pptruser \
    && mkdir -p /home/pptruser/Downloads \
    && chown -R pptruser:pptruser /home/pptruser \
    && chown -R pptruser:pptruser /opt/app

COPY package.json package-lock.json ./
RUN chown -R pptruser:pptruser package.json package-lock.json ./

# Run everything after as non-privileged user.
USER pptruser

RUN npm i --only=prod

# Install the Chrome build Puppeteer expects; fails the build if it can't.
RUN npx --no-install puppeteer browsers install chrome

COPY build ./

# tini reaps the zombie processes Chrome leaves behind and passes SIGTERM to node,
# which finishes the requests in flight before it exits.
ENTRYPOINT ["tini", "--"]
CMD ["node", "index.js"]

