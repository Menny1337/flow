const { execFileSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { dirname, resolve } = require('node:path');

const fromApp = createRequire(resolve('package.json'));
const build = process.argv[2] === 'build';
if (build) {
  execFileSync('npm', ['run', 'build:client'], {
    env: { HOME: process.env.HOME, PATH: `${dirname(process.execPath)}:${process.env.PATH}` },
    stdio: 'inherit',
  });
}

// Use the server's HTML and defaults without starting Express or connecting to MongoDB.
process.env = {
  BABEL_DISABLE_CACHE: '1', NODE_ENV: 'production', API_URL: '/editor',
  PREVIEW_URL: 'http://localhost:8002', TRANSLATIONS_ENABLED: 'true',
  webpackAssets: JSON.stringify(build ? fromApp('./dist/static/manifest.json') : {
    '/app.js': '/app.js', '/app.css': '/app.css',
  }),
};
fromApp('@babel/register')({ extensions: ['.js', '.jsx', '.ts', '.tsx'] });
const html = fromApp('./server/views/index.ts').renderIndex();
if (build) {
  writeFileSync('dist/static/index.html', html);
} else {
  writeFileSync('realbench.html', html.replace("<link rel='stylesheet' href='/app.css' />", '')
    .replace("<script src='/app.js'></script>", ''));
}
