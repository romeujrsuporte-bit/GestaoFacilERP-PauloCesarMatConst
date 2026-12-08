import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createMonitoringRouter } from './server/monitoringRoutes.ts';
import { defaultMonitoringStore } from './server/monitoringStore.ts';

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

export async function createAppServer() {
  const app = express();
  const httpServer = http.createServer(app);
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Parsing seguro com limite explícito de tamanho para APIs
  app.use('/api', express.json({ limit: '256kb' }));

  // Endpoint leve de saúde do servidor (sem expor segredos nem dados sensíveis)
  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, service: 'gestao-facil-erp' });
  });

  // Rotas da Central de Monitoramento Administrativo (protegidas por Firebase ID Token)
  app.use('/api/monitoring', createMonitoringRouter(defaultMonitoringStore));

  // Qualquer rota /api/* inexistente responde JSON 404 (nunca cai no fallback HTML da SPA)
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Endpoint não encontrado.' });
  });

  if (!isProduction) {
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer },
        hmr: !hmrDisabled,
        watch: hmrDisabled ? null : {},
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(
      express.static(distDir, {
        index: false,
        setHeaders(res, filePath) {
          if (filePath.endsWith('sw.js') || filePath.endsWith('manifest.webmanifest')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          }
        },
      })
    );

    app.get('*', (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        res.sendFile(indexPath);
      } else {
        res.status(503).send('Aplicação ainda não compilada. Execute npm run build.');
      }
    });
  }

  return { app, httpServer };
}

async function startServer() {
  const { httpServer } = await createAppServer();
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`[Gestão Fácil ERP] Servidor iniciado em http://0.0.0.0:${PORT} (${isProduction ? 'production' : 'development'})`);
  });
}

// Inicia o servidor HTTP apenas quando executado diretamente (permite importar createAppServer em testes)
const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isDirectExecution) {
  startServer().catch((err) => {
    console.error('[Gestão Fácil ERP] Falha fatal ao iniciar servidor:', err);
    process.exit(1);
  });
}
