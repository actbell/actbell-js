// node examples/webhook-receiver.mjs   (ACTBELL_WEBHOOK_SECRET=whsec_... PORT=8080)
import { createServer } from 'node:http';
import { verifyWebhook } from 'actbell';

const seen = new Set();
createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    try {
      const event = await verifyWebhook(Buffer.concat(chunks), req.headers, process.env.ACTBELL_WEBHOOK_SECRET);
      if (seen.has(event.id)) return res.writeHead(204).end(); // retried delivery
      seen.add(event.id);
      console.log(event.type, event.data.task?.title ?? '');
      res.writeHead(204).end();
    } catch (e) {
      console.warn('rejected:', e.message);
      res.writeHead(400).end();
    }
  });
}).listen(Number(process.env.PORT ?? 8080));
