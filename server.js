import http from 'http';
import fs from 'fs';
import path from 'path';
import url from 'url';
import { pipeline } from 'node:stream/promises';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, 'public');
const port = Number(process.env.PORT || 3188);

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

export function createStudioServer() {
  return http.createServer(serveFile);
}

async function serveFile(req, res) {
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const target = path.resolve(publicDir, pathname === '/' ? 'index.html' : '.' + pathname);
    if (!target.startsWith(publicDir + path.sep) || pathname.includes('\0')) {
      res.writeHead(404).end('Not found');
      return;
    }
    const stat = await fs.promises.stat(target);
    if (!stat.isFile()) {
      res.writeHead(404).end('Not found');
      return;
    }

    const etag = 'W/"' + stat.size + '-' + stat.mtimeMs + '"';
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('ETag', etag);
    const validators = req.headers['if-none-match']?.split(',').map((tag) => tag.trim());
    if (validators?.includes(etag) || validators?.includes('*')) {
      res.writeHead(304).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentTypes[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size,
    });
    if (req.method === 'HEAD') res.end();
    else await pipeline(fs.createReadStream(target), res);
  } catch (error) {
    if (res.destroyed || res.headersSent) return;
    if (error instanceof URIError || error.code === 'ERR_INVALID_URL') {
      res.writeHead(400).end('Invalid URL');
    } else if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) {
      res.writeHead(404).end('Not found');
    } else {
      console.error(error);
      res.writeHead(500).end('Internal server error');
    }
  }
}

if (process.argv[1] && url.pathToFileURL(process.argv[1]).href === import.meta.url) {
  const server = createStudioServer();
  server.listen(port, () => {
    const origin = 'http://localhost:' + server.address().port;
    console.log('Agent Docs Local Web Editor running on ' + origin);
    console.log('GitHub-only Template Builder: ' + origin + '/template-builder.html');
  });
}
