import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { Modality } from '@google/genai';
import type { LiveServerMessage } from '@google/genai';
import {
  getLiveAi,
  LIVE_MODEL,
  LIVE_SYSTEM_INSTRUCTION,
  performHealthSearch,
  searchToolDeclaration,
} from './server/gemini.ts';
import { formatGeminiError } from './server/searchParser.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';

function sendWsJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // Health check
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Grounded research search endpoint (Interactions API + Google Search)
  app.post('/api/search', async (req, res) => {
    const rawQuery = req.body?.query;
    if (typeof rawQuery !== 'string' || !rawQuery.trim()) {
      res.status(400).json({ error: 'Please provide a valid search query.' });
      return;
    }

    const query = rawQuery.trim().slice(0, 500);

    try {
      const result = await performHealthSearch(query);
      res.json(result);
    } catch (error) {
      console.error('Health search error:', error);
      const formatted = formatGeminiError(error);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  const httpServer = http.createServer(app);

  // WebSocket bridge for Gemini Live API (gemini-4-live)
  const wss = new WebSocketServer({ server: httpServer, path: '/api/live' });

  wss.on('connection', async (clientWs) => {
    if (!process.env.GEMINI_API_KEY) {
      sendWsJson(clientWs, {
        type: 'error',
        message: 'Please check your Gemini API key in Settings > Secrets.',
      });
      clientWs.close(1011, 'Missing API key');
      return;
    }

    let liveSession: Awaited<ReturnType<ReturnType<typeof getLiveAi>['live']['connect']>> | null = null;
    let isClosing = false;

    const closeAll = () => {
      if (isClosing) return;
      isClosing = true;
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // Session may already be closed
        }
        liveSession = null;
      }
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close();
      }
    };

    try {
      liveSession = await getLiveAi().live.connect({
        model: LIVE_MODEL,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: 'Zephyr',
              },
            },
          },
          systemInstruction: LIVE_SYSTEM_INSTRUCTION,
          tools: [{ functionDeclarations: [searchToolDeclaration] }],
        },
        callbacks: {
          onopen: () => {
            sendWsJson(clientWs, { type: 'ready' });
          },
          onmessage: async (message: LiveServerMessage) => {
            if (isClosing) return;

            // 1. Handle tool calls server-side via Interactions API + Google Search
            if (message.toolCall?.functionCalls?.length) {
              sendWsJson(clientWs, { type: 'status', state: 'SEARCHING' });

              for (const fc of message.toolCall.functionCalls) {
                if (fc.name === 'searchHealthNews') {
                  const queryArg = (fc.args as Record<string, unknown> | undefined)?.query;
                  const query = typeof queryArg === 'string' ? queryArg.trim() : '';

                  try {
                    const searchResult = await performHealthSearch(query || 'latest longevity research');
                    sendWsJson(clientWs, { type: 'news', item: searchResult.item });

                    liveSession?.sendToolResponse({
                      functionResponses: [
                        {
                          id: fc.id,
                          name: fc.name,
                          response: { result: searchResult.text },
                        },
                      ],
                    });
                  } catch (searchError) {
                    console.error('Live tool search error:', searchError);
                    const formatted = formatGeminiError(searchError);
                    sendWsJson(clientWs, { type: 'error', message: formatted.message });

                    liveSession?.sendToolResponse({
                      functionResponses: [
                        {
                          id: fc.id,
                          name: fc.name,
                          response: { error: formatted.message },
                        },
                      ],
                    });
                  }
                }
              }
            }

            // 2. Forward 24kHz PCM audio chunks to the browser
            const parts = message.serverContent?.modelTurn?.parts ?? [];
            for (const part of parts) {
              if (part.inlineData?.data) {
                sendWsJson(clientWs, {
                  type: 'audio',
                  data: part.inlineData.data,
                });
              }
            }

            // 3. Forward barge-in / interruption events
            if (message.serverContent?.interrupted) {
              sendWsJson(clientWs, { type: 'interrupted' });
            }

            // 4. Forward turn completion signals
            if (message.serverContent?.turnComplete) {
              sendWsJson(clientWs, { type: 'turnComplete' });
            }
          },
          onerror: (err) => {
            console.error('Gemini Live session error:', err);
            const formatted = formatGeminiError(err);
            sendWsJson(clientWs, { type: 'error', message: formatted.message });
          },
          onclose: () => {
            if (!isClosing) {
              sendWsJson(clientWs, { type: 'closed' });
              closeAll();
            }
          },
        },
      });
    } catch (error) {
      console.error('Failed to establish Gemini Live connection:', error);
      const formatted = formatGeminiError(error);
      sendWsJson(clientWs, { type: 'error', message: formatted.message });
      closeAll();
      return;
    }

    clientWs.on('message', (raw) => {
      if (isClosing || !liveSession) return;
      try {
        const parsed = JSON.parse(raw.toString()) as { type?: string; data?: string };
        if (parsed.type === 'audio' && typeof parsed.data === 'string' && parsed.data.length > 0) {
          liveSession.sendRealtimeInput({
            audio: {
              data: parsed.data,
              mimeType: 'audio/pcm;rate=16000',
            },
          });
        }
      } catch (err) {
        console.error('Malformed client WebSocket payload:', err);
      }
    });

    clientWs.on('close', () => {
      closeAll();
    });

    clientWs.on('error', () => {
      closeAll();
    });
  });

  // Mount Vite middleware in dev, or static dist in production
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.use((_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Healthspan AI server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
