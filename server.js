const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
require('dotenv').config();

const db = require('./lib/db');
const { authenticate, requireAdmin, JWT_SECRET } = require('./middleware/auth');

const app = express();
const PORT = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';

app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '10mb' }));

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 300, message: { error: 'Too many requests' } });
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: { error: 'Too many login attempts' } });
app.use('/api/', limiter);

app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/auth/login', authLimiter, (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });
  
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user) return res.status(401).json({ error: 'Invalid credentials' });
  if (user.status !== 'active') return res.status(403).json({ error: 'Account inactive' });
  
  const valid = bcrypt.compareSync(password, user.password);
  if (!valid) return res.status(401).json({ error: 'Invalid credentials' });

  const token = jwt.sign({ id: user.id, username: user.username, role: user.role, full_name: user.full_name }, JWT_SECRET, { expiresIn: '7d' });
  db.prepare('INSERT INTO activities (user_id, action, description) VALUES (?, ?, ?)').run(user.id, 'login', `${user.full_name} logged in`);
  
  res.json({ token, user: { id: user.id, username: user.username, full_name: user.full_name, email: user.email, phone: user.phone, role: user.role, avatar_color: user.avatar_color } });
});

app.post('/api/auth/change-password', authenticate, (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password || new_password.length < 8) return res.status(400).json({ error: 'Invalid' });
  
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!bcrypt.compareSync(current_password, user.password)) return res.status(401).json({ error: 'Wrong password' });
  
  const hashed = bcrypt.hashSync(new_password, 12);
  db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hashed, req.user.id);
  res.json({ success: true });
});

app.put('/api/auth/profile', authenticate, (req, res) => {
  const { full_name, email, phone, avatar_color } = req.body;
  db.prepare('UPDATE users SET full_name = ?, email = ?, phone = ?, avatar_color = ? WHERE id = ?').run(full_name, email, phone, avatar_color, req.user.id);
  const user = db.prepare('SELECT id, username, full_name, email, phone, role, avatar_color FROM users WHERE id = ?').get(req.user.id);
  res.json(user);
});

app.get('/api/auth/me', authenticate, (req, res) => {
  const user = db.prepare('SELECT id, username, full_name, email, phone, role, avatar_color, created_at FROM users WHERE id = ?').get(req.user.id);
  res.json(user);
});

app.get('/api/users', authenticate, requireAdmin, (req, res) => {
  const users = db.prepare(`SELECT u.*, (SELECT COUNT(*) FROM clients WHERE assigned_to = u.id) as client_count FROM users u ORDER BY u.role DESC, u.full_name`).all();
  res.json(users);
});

app.post('/api/users', authenticate, requireAdmin, (req, res) => {
  const { username, password, full_name, email, phone, role, avatar_color } = req.body;
  if (!username || !password || !full_name || password.length < 8) return res.status(400).json({ error: 'Invalid' });
  try {
    const hashed = bcrypt.hashSync(password, 12);
    const result = db.prepare('INSERT INTO users (username, password, full_name, email, phone, role, avatar_color) VALUES (?, ?, ?, ?, ?, ?, ?)').run(username, hashed, full_name, email, phone, role || 'sales', avatar_color || '#6366f1');
    res.json({ id: result.lastInsertRowid });
  } catch { res.status(400).json({ error: 'Username exists' }); }
});

app.put('/api/users/:id', authenticate, requireAdmin, (req, res) => {
  const { full_name, email, phone, role, avatar_color, status, password } = req.body;
  if (password) {
    if (password.length < 8) return res.status(400).json({ error: 'Password too short' });
    const hashed = bcrypt.hashSync(password, 12);
    db.prepare('UPDATE users SET full_name=?, email=?, phone=?, role=?, avatar_color=?, status=?, password=? WHERE id=?').run(full_name, email, phone, role, avatar_color, status, hashed, req.params.id);
  } else {
    db.prepare('UPDATE users SET full_name=?, email=?, phone=?, role=?, avatar_color=?, status=? WHERE id=?').run(full_name, email, phone, role, avatar_color, status, req.params.id);
  }
  res.json({ success: true });
});

app.delete('/api/users/:id', authenticate, requireAdmin, (req, res) => {
  if (parseInt(req.params.id) === req.user.id) return res.status(400).json({ error: 'Cannot delete yourself' });
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

app.get('/api/clients', authenticate, (req, res) => {
  const { status, search } = req.query;
  let query = `SELECT c.*, u.full_name as assigned_to_name FROM clients c LEFT JOIN users u ON c.assigned_to = u.id WHERE 1=1`;
  const params = [];
  if (req.user.role !== 'admin') { query += ' AND c.assigned_to = ?'; params.push(req.user.id); }
  if (status) { query += ' AND c.status = ?'; params.push(status); }
  if (search) { query += ' AND (c.name LIKE ? OR c.company LIKE ? OR c.email LIKE ?)'; const s = `%${search}%`; params.push(s, s, s); }
  query += ' ORDER BY c.created_at DESC';
  res.json(db.prepare(query).all(...params));
});

app.get('/api/clients/:id', authenticate, (req, res) => {
  const client = db.prepare(`SELECT c.*, u.full_name as assigned_to_name FROM clients c LEFT JOIN users u ON c.assigned_to = u.id WHERE c.id = ?`).get(req.params.id);
  if (!client) return res.status(404).json({ error: 'Not found' });
  if (req.user.role !== 'admin' && client.assigned_to !== req.user.id) return res.status(403).json({ error: 'Access denied' });
  
  const brief = db.prepare('SELECT * FROM client_briefs WHERE client_id = ?').get(req.params.id);
  const calls = db.prepare(`SELECT calls.*, u.full_name as user_name FROM calls LEFT JOIN users u ON calls.user_id = u.id WHERE client_id = ? ORDER BY call_date DESC`).all(req.params.id);
  const meetings = db.prepare(`SELECT meetings.*, u.full_name as user_name FROM meetings LEFT JOIN users u ON meetings.user_id = u.id WHERE client_id = ? ORDER BY meeting_date DESC`).all(req.params.id);
  const todos = db.prepare('SELECT * FROM todos WHERE client_id = ? ORDER BY due_date ASC').all(req.params.id);
  res.json({ ...client, brief, calls, meetings, todos });
});

app.post('/api/clients', authenticate, (req, res) => {
  const { name, company, email, phone, industry, status, source, estimated_value, notes, assigned_to } = req.body;
  if (!name) return res.status(400).json({ error: 'Name required' });
  const assignedId = req.user.role === 'admin' ? (assigned_to || req.user.id) : req.user.id;
  const result = db.prepare('INSERT INTO clients (name, company, email, phone, industry, status, source, assigned_to, estimated_value, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(name, company, email, phone, industry, status || 'lead', source, assignedId, estimated_value || 0, notes);
  res.json({ id: result.lastInsertRowid });
});

app.put('/api/clients/:id', authenticate, (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
  if (!client) return res.status(404).json({ error: 'Not found' });
  if (req.user.role !== 'admin' && client.assigned_to !== req.user.id) return res.status(403).json({ error: 'Access denied' });
  
  const { name, company, email, phone, industry, status, source, estimated_value, notes, assigned_to } = req.body;
  const newAssignee = req.user.role === 'admin' && assigned_to ? assigned_to : client.assigned_to;
  db.prepare('UPDATE clients SET name=?, company=?, email=?, phone=?, industry=?, status=?, source=?, estimated_value=?, notes=?, assigned_to=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(name, company, email, phone, industry, status, source, estimated_value, notes, newAssignee, req.params.id);
  res.json({ success: true });
});

app.delete('/api/clients/:id', authenticate, (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
  if (!client) return res.status(404).json({ error: 'Not found' });
  if (req.user.role !== 'admin' && client.assigned_to !== req.user.id) return res.status(403).json({ error: 'Access denied' });
  db.prepare('DELETE FROM client_briefs WHERE client_id = ?').run(req.params.id);
  db.prepare('DELETE FROM clients WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

app.get('/api/clients/:id/brief', authenticate, (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
  if (!client) return res.status(404).json({ error: 'Not found' });
  if (req.user.role !== 'admin' && client.assigned_to !== req.user.id) return res.status(403).json({ error: 'Access denied' });
  const brief = db.prepare('SELECT * FROM client_briefs WHERE client_id = ?').get(req.params.id);
  res.json(brief || {});
});

app.put('/api/clients/:id/brief', authenticate, (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
  if (!client) return res.status(404).json({ error: 'Not found' });
  if (req.user.role !== 'admin' && client.assigned_to !== req.user.id) return res.status(403).json({ error: 'Access denied' });
  
  const { budget, goals, target_audience, services_interested, current_challenges, competitors, preferences, internal_notes } = req.body;
  const existing = db.prepare('SELECT id FROM client_briefs WHERE client_id = ?').get(req.params.id);
  if (existing) {
    db.prepare('UPDATE client_briefs SET budget=?, goals=?, target_audience=?, services_interested=?, current_challenges=?, competitors=?, preferences=?, internal_notes=?, updated_at=CURRENT_TIMESTAMP WHERE client_id=?').run(budget, goals, target_audience, services_interested, current_challenges, competitors, preferences, internal_notes, req.params.id);
  } else {
    db.prepare('INSERT INTO client_briefs (client_id, budget, goals, target_audience, services_interested, current_challenges, competitors, preferences, internal_notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(req.params.id, budget, goals, target_audience, services_interested, current_challenges, competitors, preferences, internal_notes);
  }
  res.json({ success: true });
});

app.get('/api/calls', authenticate, (req, res) => {
  const { client_id } = req.query;
  let query = `SELECT calls.*, c.name as client_name, c.company as client_company, u.full_name as user_name FROM calls LEFT JOIN clients c ON calls.client_id = c.id LEFT JOIN users u ON calls.user_id = u.id WHERE 1=1`;
  const params = [];
  if (req.user.role !== 'admin') { query += ' AND calls.user_id = ?'; params.push(req.user.id); }
  if (client_id) { query += ' AND calls.client_id = ?'; params.push(client_id); }
  query += ' ORDER BY calls.call_date DESC LIMIT 500';
  res.json(db.prepare(query).all(...params));
});

app.post('/api/calls', authenticate, (req, res) => {
  const { client_id, call_date, duration, call_type, outcome, subject, notes, next_follow_up } = req.body;
  if (!client_id || !call_date) return res.status(400).json({ error: 'Required' });
  const result = db.prepare('INSERT INTO calls (user_id, client_id, call_date, duration, call_type, outcome, subject, notes, next_follow_up) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(req.user.id, client_id, call_date, duration || 0, call_type || 'outbound', outcome || 'connected', subject, notes, next_follow_up);
  res.json({ id: result.lastInsertRowid });
});

app.put('/api/calls/:id', authenticate, (req, res) => {
  const call = db.prepare('SELECT * FROM calls WHERE id = ?').get(req.params.id);
  if (!call) return res.status(404).json({ error: 'Not found' });
  if (req.user.role !== 'admin' && call.user_id !== req.user.id) return res.status(403).json({ error: 'Access denied' });
  const { call_date, duration, call_type, outcome, subject, notes, next_follow_up } = req.body;
  db.prepare('UPDATE calls SET call_date=?, duration=?, call_type=?, outcome=?, subject=?, notes=?, next_follow_up=? WHERE id=?').run(call_date, duration, call_type, outcome, subject, notes, next_follow_up, req.params.id);
  res.json({ success: true });
});

app.delete('/api/calls/:id', authenticate, (req, res) => {
  const call = db.prepare('SELECT * FROM calls WHERE id = ?').get(req.params.id);
  if (!call) return res.status(404).json({ error: 'Not found' });
  if (req.user.role !== 'admin' && call.user_id !== req.user.id) return res.status(403).json({ error: 'Access denied' });
  db.prepare('DELETE FROM calls WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

app.get('/api/meetings', authenticate, (req, res) => {
  const { status, client_id } = req.query;
  let query = `SELECT meetings.*, c.name as client_name, c.company as client_company, u.full_name as user_name FROM meetings LEFT JOIN clients c ON meetings.client_id = c.id LEFT JOIN users u ON meetings.user_id = u.id WHERE 1=1`;
  const params = [];
  if (req.user.role !== 'admin') { query += ' AND meetings.user_id = ?'; params.push(req.user.id); }
  if (status) { query += ' AND meetings.status = ?'; params.push(status); }
  if (client_id) { query += ' AND meetings.client_id = ?'; params.push(client_id); }
  query += ' ORDER BY meetings.meeting_date DESC LIMIT 500';
  res.json(db.prepare(query).all(...params));
});

app.post('/api/meetings', authenticate, (req, res) => {
  const { client_id, title, meeting_date, duration, location, meeting_type, status, attendees, agenda, mom, decisions, action_items, next_meeting } = req.body;
  if (!client_id || !title || !meeting_date) return res.status(400).json({ error: 'Required' });
  const result = db.prepare('INSERT INTO meetings (user_id, client_id, title, meeting_date, duration, location, meeting_type, status, attendees, agenda, mom, decisions, action_items, next_meeting) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(req.user.id, client_id, title, meeting_date, duration || 60, location, meeting_type || 'in-person', status || 'scheduled', attendees, agenda, mom, decisions, action_items, next_meeting);
  res.json({ id: result.lastInsertRowid });
});

app.put('/api/meetings/:id', authenticate, (req, res) => {
  const meeting = db.prepare('SELECT * FROM meetings WHERE id = ?').get(req.params.id);
  if (!meeting) return res.status(404).json({ error: 'Not found' });
  if (req.user.role !== 'admin' && meeting.user_id !== req.user.id) return res.status(403).json({ error: 'Access denied' });
  const { title, meeting_date, duration, location, meeting_type, status, attendees, agenda, mom, decisions, action_items, next_meeting } = req.body;
  db.prepare('UPDATE meetings SET title=?, meeting_date=?, duration=?, location=?, meeting_type=?, status=?, attendees=?, agenda=?, mom=?, decisions=?, action_items=?, next_meeting=? WHERE id=?').run(title, meeting_date, duration, location, meeting_type, status, attendees, agenda, mom, decisions, action_items, next_meeting, req.params.id);
  res.json({ success: true });
});

app.delete('/api/meetings/:id', authenticate, (req, res) => {
  const meeting = db.prepare('SELECT * FROM meetings WHERE id = ?').get(req.params.id);
  if (!meeting) return res.status(404).json({ error: 'Not found' });
  if (req.user.role !== 'admin' && meeting.user_id !== req.user.id) return res.status(403).json({ error: 'Access denied' });
  db.prepare('DELETE FROM meetings WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

app.get('/api/todos', authenticate, (req, res) => {
  const { status, priority } = req.query;
  let query = `SELECT todos.*, c.name as client_name, u.full_name as user_name FROM todos LEFT JOIN clients c ON todos.client_id = c.id LEFT JOIN users u ON todos.user_id = u.id WHERE 1=1`;
  const params = [];
  if (req.user.role !== 'admin') { query += ' AND todos.user_id = ?'; params.push(req.user.id); }
  if (status) { query += ' AND todos.status = ?'; params.push(status); }
  if (priority) { query += ' AND todos.priority = ?'; params.push(priority); }
  query += ' ORDER BY todos.due_date ASC';
  res.json(db.prepare(query).all(...params));
});

app.post('/api/todos', authenticate, (req, res) => {
  const { title, description, due_date, priority, status, client_id, category } = req.body;
  if (!title) return res.status(400).json({ error: 'Title required' });
  const result = db.prepare('INSERT INTO todos (user_id, title, description, due_date, priority, status, client_id, category) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(req.user.id, title, description, due_date, priority || 'medium', status || 'pending', client_id, category);
  res.json({ id: result.lastInsertRowid });
});

app.put('/api/todos/:id', authenticate, (req, res) => {
  const todo = db.prepare('SELECT * FROM todos WHERE id = ?').get(req.params.id);
  if (!todo) return res.status(404).json({ error: 'Not found' });
  if (req.user.role !== 'admin' && todo.user_id !== req.user.id) return res.status(403).json({ error: 'Access denied' });
  const { title, description, due_date, priority, status, client_id, category } = req.body;
  const completed_at = status === 'completed' && !todo.completed_at ? new Date().toISOString() : (status !== 'completed' ? null : todo.completed_at);
  db.prepare('UPDATE todos SET title=?, description=?, due_date=?, priority=?, status=?, client_id=?, category=?, completed_at=? WHERE id=?').run(title, description, due_date, priority, status, client_id, category, completed_at, req.params.id);
  res.json({ success: true });
});

app.delete('/api/todos/:id', authenticate, (req, res) => {
  const todo = db.prepare('SELECT * FROM todos WHERE id = ?').get(req.params.id);
  if (!todo) return res.status(404).json({ error: 'Not found' });
  if (req.user.role !== 'admin' && todo.user_id !== req.user.id) return res.status(403).json({ error: 'Access denied' });
  db.prepare('DELETE FROM todos WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

app.get('/api/stats/dashboard', authenticate, (req, res) => {
  const isAdmin = req.user.role === 'admin';
  const userFilter = isAdmin ? '' : 'AND user_id = ?';
  const params = isAdmin ? [] : [req.user.id];
  
  const runCount = (sql) => {
    const stmt = db.prepare(sql);
    return isAdmin ? stmt.get().c : stmt.get(req.user.id).c;
  };
  
  const stats = {
    totalClients: runCount(`SELECT COUNT(*) as c FROM clients WHERE 1=1 ${isAdmin ? '' : 'AND assigned_to = ?'}`),
    activeClients: runCount(`SELECT COUNT(*) as c FROM clients WHERE status IN ('active', 'prospect') ${isAdmin ? '' : 'AND assigned_to = ?'}`),
    totalCalls: runCount(`SELECT COUNT(*) as c FROM calls WHERE 1=1 ${isAdmin ? '' : 'AND user_id = ?'}`),
    todayCalls: runCount(`SELECT COUNT(*) as c FROM calls WHERE date(call_date) = date('now') ${isAdmin ? '' : 'AND user_id = ?'}`),
    weekCalls: runCount(`SELECT COUNT(*) as c FROM calls WHERE date(call_date) >= date('now', '-7 days') ${isAdmin ? '' : 'AND user_id = ?'}`),
    totalMeetings: runCount(`SELECT COUNT(*) as c FROM meetings WHERE 1=1 ${isAdmin ? '' : 'AND user_id = ?'}`),
    upcomingMeetingsCount: runCount(`SELECT COUNT(*) as c FROM meetings WHERE meeting_date >= datetime('now') AND status = 'scheduled' ${isAdmin ? '' : 'AND user_id = ?'}`),
    completedMeetings: runCount(`SELECT COUNT(*) as c FROM meetings WHERE status = 'completed' ${isAdmin ? '' : 'AND user_id = ?'}`),
    totalTodos: runCount(`SELECT COUNT(*) as c FROM todos WHERE 1=1 ${isAdmin ? '' : 'AND user_id = ?'}`),
    pendingTodosCount: runCount(`SELECT COUNT(*) as c FROM todos WHERE status = 'pending' ${isAdmin ? '' : 'AND user_id = ?'}`),
    overdueTodos: runCount(`SELECT COUNT(*) as c FROM todos WHERE status != 'completed' AND due_date < date('now') ${isAdmin ? '' : 'AND user_id = ?'}`),
    pipelineValue: (() => {
      const sql = `SELECT COALESCE(SUM(estimated_value), 0) as v FROM clients WHERE status IN ('lead', 'prospect', 'active') ${isAdmin ? '' : 'AND assigned_to = ?'}`;
      return isAdmin ? db.prepare(sql).get().v : db.prepare(sql).get(req.user.id).v;
    })(),
  };
  
  const callsByDay = db.prepare(`SELECT date(call_date) as day, COUNT(*) as count FROM calls WHERE date(call_date) >= date('now', '-7 days') ${userFilter} GROUP BY date(call_date) ORDER BY day ASC`).all(...params);
  const meetingsByStatus = db.prepare(`SELECT status, COUNT(*) as count FROM meetings WHERE 1=1 ${userFilter} GROUP BY status`).all(...params);
  const todosByPriority = db.prepare(`SELECT priority, COUNT(*) as count FROM todos WHERE status != 'completed' ${userFilter} GROUP BY priority`).all(...params);
  
  const upcomingMeetings = db.prepare(`SELECT meetings.*, c.name as client_name, c.company as client_company, u.full_name as user_name FROM meetings LEFT JOIN clients c ON meetings.client_id = c.id LEFT JOIN users u ON meetings.user_id = u.id WHERE meetings.meeting_date >= datetime('now') AND meetings.status = 'scheduled' ${userFilter} ORDER BY meetings.meeting_date ASC LIMIT 5`).all(...params);
  const recentCalls = db.prepare(`SELECT calls.*, c.name as client_name, c.company as client_company, u.full_name as user_name FROM calls LEFT JOIN clients c ON calls.client_id = c.id LEFT JOIN users u ON calls.user_id = u.id WHERE 1=1 ${userFilter} ORDER BY calls.call_date DESC LIMIT 5`).all(...params);
  const pendingTodos = db.prepare(`SELECT todos.*, c.name as client_name, u.full_name as user_name FROM todos LEFT JOIN clients c ON todos.client_id = c.id LEFT JOIN users u ON todos.user_id = u.id WHERE todos.status != 'completed' ${userFilter} ORDER BY todos.due_date ASC LIMIT 5`).all(...params);
  
  const result = { ...stats, callsByDay, meetingsByStatus, todosByPriority, upcomingMeetings, recentCalls, pendingTodos };
  
  if (isAdmin) {
    result.teamPerformance = db.prepare(`SELECT u.id, u.full_name, u.avatar_color, (SELECT COUNT(*) FROM clients WHERE assigned_to = u.id) as clients, (SELECT COUNT(*) FROM calls WHERE user_id = u.id) as calls, (SELECT COUNT(*) FROM meetings WHERE user_id = u.id) as meetings, (SELECT COUNT(*) FROM todos WHERE user_id = u.id AND status = 'completed') as todos_completed, (SELECT COALESCE(SUM(estimated_value), 0) FROM clients WHERE assigned_to = u.id) as pipeline FROM users u WHERE u.role = 'sales' ORDER BY u.full_name`).all();
    result.recentActivities = db.prepare(`SELECT activities.*, u.full_name as user_name FROM activities LEFT JOIN users u ON activities.user_id = u.id ORDER BY activities.created_at DESC LIMIT 10`).all();
  }
  res.json(result);
});

app.get('/api/stats/team', authenticate, requireAdmin, (req, res) => {
  const teamData = db.prepare(`SELECT u.id, u.full_name, u.avatar_color, u.email, (SELECT COUNT(*) FROM clients WHERE assigned_to = u.id) as total_clients, (SELECT COUNT(*) FROM clients WHERE assigned_to = u.id AND status = 'active') as active_clients, (SELECT COUNT(*) FROM calls WHERE user_id = u.id AND date(call_date) >= date('now', '-30 days')) as calls_30d, (SELECT COUNT(*) FROM meetings WHERE user_id = u.id AND meeting_date >= date('now', '-30 days')) as meetings_30d, (SELECT COUNT(*) FROM meetings WHERE user_id = u.id AND status = 'completed') as completed_meetings, (SELECT COALESCE(SUM(estimated_value), 0) FROM clients WHERE assigned_to = u.id AND status != 'inactive') as pipeline_value FROM users u WHERE u.role = 'sales' ORDER BY pipeline_value DESC`).all();
  res.json(teamData);
});

app.get('/api/activities', authenticate, requireAdmin, (req, res) => {
  const activities = db.prepare(`SELECT activities.*, u.full_name as user_name, u.avatar_color FROM activities LEFT JOIN users u ON activities.user_id = u.id ORDER BY activities.created_at DESC LIMIT 100`).all();
  res.json(activities);
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

if (process.env.VERCEL !== '1') {
  app.listen(PORT, () => {
    console.log(`\n🚀 Limitless Sales System running on http://localhost:${PORT}`);
    console.log(`\n🔐 Login credentials:`);
    console.log(`   Admin: username=admin, password=Limitless@2026!`);
    console.log(`   Sales: username=sara/omar/lina/mahmoud, password=Sales@2026!`);
    console.log(`\n⚠️  IMPORTANT: Change passwords immediately after first login!\n`);
  });
}

module.exports = app;