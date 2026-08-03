import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repaintSurface } from './repaint.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

app.post('/api/repaint', async (req, res) => {
  const { image, surface, colorHex, colorName } = req.body || {};
  if (typeof image !== 'string' || !image.startsWith('data:image/')) {
    return res.status(400).json({ error: 'Expected a base64 data URL under "image".' });
  }
  if (surface !== 'walls' && surface !== 'ceiling') {
    return res.status(400).json({ error: 'Expected "surface" to be "walls" or "ceiling".' });
  }
  if (typeof colorHex !== 'string' || !HEX_RE.test(colorHex)) {
    return res.status(400).json({ error: 'Expected "colorHex" as a #RRGGBB string.' });
  }

  try {
    const result = await repaintSurface({
      imageDataUrl: image,
      surface,
      colorHex,
      colorName: typeof colorName === 'string' && colorName ? colorName : colorHex
    });
    res.json(result);
  } catch (err) {
    console.error('[repaint]', err.code || '', err.message);
    const status = { NO_API_KEY: 503, TIMEOUT: 504 }[err.code] || 502;
    res.status(status).json({ error: err.message, code: err.code || 'REPAINT_FAILED' });
  }
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`REPAINT server listening on http://localhost:${port}`);
});
