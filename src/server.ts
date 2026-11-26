import express from 'express';
import { Session } from './agent/session';
import { loadConfig } from './config';
import { AgentEvent, SessionInit } from './agent/session';
import { randomUUID } from 'node:crypto';

const app = express();
const PORT = 3000;

// Global storage for active sessions
const activeSessions = new Map<string, Session>();

// Middleware to load config once
const config = loadConfig();

// --- API Endpoints ---

// 1. Start a new session
app.post('/session/start', (req, res) => {
  try {
    // Minimal session initialization from request body
    const { model, cwd, title, messages } = req.body;
    if (!model || !cwd) {
      return res.status(400).send({ error: 'model and cwd are required' });
    }

    // Simplified init; a real implementation would use the full config
    const sessionInit: SessionInit = {
      config: config,
      mode: 'chat', // Default to chat
      cwd: cwd,
      model: model,
      systemPrompt: (s) => config.models.ask, // placeholder
      title: title,
      messages: messages || [],
      ephemeral: false,
      tools: [], // Tools are derived from config
    };

    const session = new Session(sessionInit);
    const sessionId = session.id;
    activeSessions.set(sessionId, session);

    res.status(201).send({ sessionId: sessionId, status: 'started' });
  } catch (e) {
    console.error('Error starting session:', e);
    res.status(500).send({ error: 'Internal error during session initialization' });
  }
});

// 2. Send a message / continue session
// This needs to be a stream/long-poll to handle the generator logic from Session.run
app.post('/session/:id/message', (req, res) => {
  const { id } = req.params;
  const session = activeSessions.get(id);
  if (!session) {
    return res.status(404).send({ error: 'Session not found' });
  }
  const { input } = req.body;
  if (!input) {
    return res.status(400).send({ error: 'input message is required' });
  }

  // NOTE: The original Session.run is a generator. This requires a custom response handling (e.g., readable stream).
  // For simplicity here, we'll simulate a limited run and emit events manually.
  
  const eventEmitter = new (require('events')).EventEmitter();
  const runPromise = (async () => {
    try {
      // In a real scenario, we wrap the generator's output (AgentEvent) into network events.
      // For this POC, we simulate a few steps.
      const generator = session.run(input, { signal: new AbortController().signal, approve: async (r) => 'yes' });
      let event;
      while (!(event = await generator.next()).done) {
        eventEmitter.emit('event', event.value);
      }
      eventEmitter.emit('end');
    } catch (e) {
      eventEmitter.emit('error', e.message);
    }
  })();

  // Set up a long-polling or streaming response (e.g., Server-Sent Events)
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write('data: {"type": "status", "text": "processing"}\n\n');

  // Handle termination
  const cleanup = setInterval(() => {
    if (runPromise.isFulfilled) {
      clearInterval(cleanup);
      res.end();
    }
  }, 100);

  // Stream events to the client
  const eventListener = (event: AgentEvent) => {
    res.write(JSON.stringify(event) + '\n\n');
  };
  const errorListener = (e: string) => {
    res.write(JSON.stringify({ type: 'error', text: e }) + '\n\n');
  };
  
  eventEmitter.on('event', eventListener);
  eventEmitter.on('error', errorListener);
  eventEmitter.on('end', () => {
    eventEmitter.removeListener('event', eventListener);
    eventEmitter.removeListener('error', errorListener);
    res.write('data: {"type": "status", "text": "complete"}\n\n');
    res.end();
    // We might want to save the session state here
    session.save();
  });
});

app.listen(PORT, () => {
  console.log(`Web API running at http://localhost:${PORT}`);
  console.log(`Agent initialized. Session state is now ready for web interaction.`);
});