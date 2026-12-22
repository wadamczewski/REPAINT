import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Static files only: photos are analyzed and repainted in the browser, never sent here.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.use(express.static(path.join(__dirname, '..', 'public')));

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`REPAINT server listening on http://localhost:${port}`);
});
