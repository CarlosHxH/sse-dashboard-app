import express from 'express';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DB, ORMValidationError } from './myORM.js';

process.loadEnvFile();

DB.setup(process.env.DATABASE || "database.db");

// ==========================================
// 1. MODELOS E SCHEMAS (ORM)
// ==========================================
class User extends DB {
  static beforeCreate(data) {
    if (data.email) data.email = data.email.toLowerCase().trim();
    if (data.password) data.password = `hashed_salt_${data.password}`;
  }
}
class Metric extends DB {}
class Notification extends DB {}

const schemas = {
  users: {
    id: User.INTEGER().SERIAL(),
    email: User.STRING().NOT_NULL(),
    password: User.STRING().NOT_NULL(),
    active: User.BOOLEAN().DEFAULT('TRUE'),
    update_at: User.DATETIME().DEFAULT('CURRENT_TIMESTAMP'),
    created_at: User.DATETIME().DEFAULT('CURRENT_TIMESTAMP')
  },
  metrics: {
    id: Metric.STRING().PRIMARY(),
    value: Metric.FLOAT(),
    created_at: Metric.DATETIME().DEFAULT('CURRENT_TIMESTAMP'),
    update_at: Metric.DATETIME().DEFAULT('CURRENT_TIMESTAMP')
  },
  notifications: {
    id: Notification.INTEGER().SERIAL(),
    message: Notification.STRING().NOT_NULL(),
    created_at: Notification.DATETIME().DEFAULT('CURRENT_TIMESTAMP'),
    update_at: Notification.DATETIME().DEFAULT('CURRENT_TIMESTAMP')
  }
};

// Inicialização dinâmica de tabelas
User.up('users', schemas.users);
Metric.up('metrics', schemas.metrics);
Notification.up('notifications', schemas.notifications);

// População Inicial de Métricas
try {
  if (Metric.count() === 0) {
    Metric.create({ id: 'vendas_hoje', value: 1000 });
    Metric.create({ id: 'usuarios_ativos', value: 0 });
  }
} catch (err) {
  console.error("Erro ao inicializar métricas:", err.message);
}

// ==========================================
// 2. CONFIGURAÇÃO DO SERVIDOR & SSE
// ==========================================
const app = express();
app.use(express.json());
app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), 'public')));

const PORT = process.env.PORT || 3000;
const dbEvents = new EventEmitter();
const EVENT_NAME = 'db_update';
let clients = [];

dbEvents.on(EVENT_NAME, (eventData) => {
  clients.forEach(c => c.res.write(`event: ${eventData.type}\ndata: ${JSON.stringify(eventData.payload)}\n\n`));
});

app.get('/api/events', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 10000\ndata: {"status": "connected"}\n\n');
  
  const client = { id: Date.now(), res };
  clients.push(client);
  req.on('close', () => clients = clients.filter(c => c.id !== client.id));
});

// ==========================================
// 3. FUNÇÕES AUXILIARES (REAPROVEITAMENTO)
// ==========================================
const emitEvent = (type, payload) => dbEvents.emit(EVENT_NAME, { type, payload });

// Dados inválidos do cliente (coluna desconhecida, payload vazio, constraint) => 400; demais => 500
const errorStatus = (err) =>
  (err instanceof ORMValidationError || /constraint/i.test(err.message)) ? 400 : 500;

// Sincroniza e emite a contagem de usuários ativos para o painel em tempo real
function syncActiveUsersMetric() {
  const total = User.count();
  Metric.update({ value: total, update_at: new Date() }, { id: 'usuarios_ativos' });
  emitEvent('metric_update', { id: 'usuarios_ativos', value: total, updated_at: new Date() });
  return total;
}

// ==========================================
// 4. ENDPOINTS DA API
// ==========================================

app.get('/api/dashboard', (req, res) => {
  try { res.json(DB.db.prepare('SELECT * FROM metrics').all()); } 
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/metrics', (req, res) => {
  if (!Array.isArray(req.body)) return res.status(400).json({ error: 'Requer um array de métricas.' });
  try {
    Metric.transaction(() => {
      for (const { id, value } of req.body) {
        const val = Math.trunc(value);
        if (Metric.update({ value: val, update_at: new Date() }, { id }).changes === 0) throw new Error(`Métrica '${id}' não encontrada.`);
        emitEvent('metric_update', { id, value: val, updated_at: new Date() });
      }
    });
    res.json({ success: true });
  } catch (err) {
    res.status(err.message.includes('não encontrada') ? 404 : 500).json({ error: err.message });
  }
});

app.post('/api/notifications', (req, res) => {
  const { message } = req.body;
  if (!message) return res.status(400).json({ error: 'Mensagem vazia.' });
  try {
    const result = Notification.insert({ message });
    const payload = { id: result.lastInsertRowid, message, created_at: new Date() };
    emitEvent('notification', payload);
    res.json({ success: true, payload });
  } catch (err) { res.status(errorStatus(err)).json({ error: err.message }); }
});

// CRUD de Usuários Otimizado
app.get('/api/users', (req, res) => {
  try { res.json(User.find()); } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/users', (req, res) => {
  try {
    const user = User.create(req.body);
    syncActiveUsersMetric();
    emitEvent('user_created', user);
    res.status(201).json(user);
  } catch (err) { res.status(errorStatus(err)).json({ error: err.message }); }
});
app.put('/api/users/:id', (req, res) => {
  try {
    const { email, active } = req.body;
    const upd = { active, update_at: new Date(), ...(email && { email: email.toLowerCase().trim() }) };
    
    if (User.update(upd, { id: req.params.id }).changes === 0) return res.status(404).json({ error: 'Usuário não encontrado.' });
    
    const updatedUser = DB.db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    emitEvent('user_updated', updatedUser);
    res.json({ success: true, user: updatedUser });
  } catch (err) { res.status(errorStatus(err)).json({ error: err.message }); }
});
app.delete('/api/users/:id', (req, res) => {
  try {
    if (User.delete({ id: req.params.id }).changes === 0) return res.status(404).json({ error: 'Usuário não encontrado.' });
    syncActiveUsersMetric();
    emitEvent('user_deleted', { id: parseInt(req.params.id) });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.listen(PORT, () => console.log(`Servidor: http://localhost:${PORT}`));