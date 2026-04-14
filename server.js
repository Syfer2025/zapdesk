const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const Datastore = require('@seald-io/nedb');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const wpp = require('./whatsapp');

const app = express();
const PORT = 3005;

// In-memory QR storage (instanceId → base64)
const qrCodes = {};

// ─── DATABASE ──────────────────────────────────────────────────────────────
const db = {
  users: new Datastore({ filename: path.join(__dirname, 'data/users.db'), autoload: true }),
  instances: new Datastore({ filename: path.join(__dirname, 'data/instances.db'), autoload: true }),
  conversations: new Datastore({ filename: path.join(__dirname, 'data/conversations.db'), autoload: true }),
  messages: new Datastore({ filename: path.join(__dirname, 'data/messages.db'), autoload: true }),
};

// Promisify nedb
const dbFind = (store, query, sort = {}) => new Promise((res, rej) => {
  let cursor = store.find(query);
  if (Object.keys(sort).length) cursor = cursor.sort(sort);
  cursor.exec((err, docs) => err ? rej(err) : res(docs));
});
const dbFindOne = (store, query) => new Promise((res, rej) => store.findOne(query, (err, doc) => err ? rej(err) : res(doc)));
const dbInsert = (store, doc) => new Promise((res, rej) => store.insert(doc, (err, d) => err ? rej(err) : res(d)));
const dbUpdate = (store, query, update, opts = {}) => new Promise((res, rej) => store.update(query, update, opts, (err, n) => err ? rej(err) : res(n)));

// Seed demo data
async function seedDemoConversations(instanceId) {
  const existing = await dbFindOne(db.conversations, { instanceId });
  if (existing) return;

  const c1 = uuidv4(), c2 = uuidv4(), c3 = uuidv4();
  await dbInsert(db.conversations, { _id: c1, instanceId, contactPhone: '5511991234567', contactName: 'Maria Silva', lastMessage: 'Olá! Gostaria de saber sobre os preços.', lastMessageTime: new Date().toISOString(), unread: 2 });
  await dbInsert(db.conversations, { _id: c2, instanceId, contactPhone: '5521987654321', contactName: 'João Santos', lastMessage: 'Boa tarde, já finalizaram meu pedido?', lastMessageTime: new Date(Date.now() - 3600000).toISOString(), unread: 1 });
  await dbInsert(db.conversations, { _id: c3, instanceId, contactPhone: '5531976543210', contactName: 'Carlos Lima', lastMessage: 'Consegui resolver, obrigado!', lastMessageTime: new Date(Date.now() - 86400000).toISOString(), unread: 0 });

  await dbInsert(db.messages, { _id: uuidv4(), convId: c1, content: 'Olá! Vi o produto no Instagram.', sender: 'contact', createdAt: new Date(Date.now() - 7200000).toISOString() });
  await dbInsert(db.messages, { _id: uuidv4(), convId: c1, content: 'Olá! Gostaria de saber sobre os preços.', sender: 'contact', createdAt: new Date().toISOString() });
  await dbInsert(db.messages, { _id: uuidv4(), convId: c2, content: 'Fiz um pedido hoje cedo.', sender: 'contact', createdAt: new Date(Date.now() - 7200000).toISOString() });
  await dbInsert(db.messages, { _id: uuidv4(), convId: c2, content: 'Boa tarde, já finalizaram meu pedido?', sender: 'contact', createdAt: new Date(Date.now() - 3600000).toISOString() });
  await dbInsert(db.messages, { _id: uuidv4(), convId: c3, content: 'Tive um problema com o produto.', sender: 'contact', createdAt: new Date(Date.now() - 90000000).toISOString() });
  await dbInsert(db.messages, { _id: uuidv4(), convId: c3, content: 'Consegui resolver, obrigado!', sender: 'contact', createdAt: new Date(Date.now() - 86400000).toISOString() });
}

// ─── MIDDLEWARE ─────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: 'zapdesk-secret-2024',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 86400000 }
}));
const requireAuth = (req, res, next) => { if (!req.session.userId) return res.redirect('/login'); next(); };

// ─── HTML HELPER ─────────────────────────────────────────────────────────────
function layout(title, body) {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${title} — ZapDesk</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&display=swap" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Inter',sans-serif;background:#0f0f13;color:#e2e8f0;min-height:100vh}
.btn{display:inline-flex;align-items:center;gap:8px;padding:10px 20px;border-radius:10px;font-size:14px;font-weight:600;cursor:pointer;border:none;transition:all .2s;text-decoration:none}
.btn-primary{background:linear-gradient(135deg,#25d366,#128c7e);color:#fff}
.btn-primary:hover{transform:translateY(-1px);box-shadow:0 8px 25px rgba(37,211,102,.35)}
.btn-secondary{background:#1e1e2e;color:#94a3b8;border:1px solid #2d2d3d}
.btn-secondary:hover{background:#2d2d3d;color:#e2e8f0}
.btn-sm{padding:7px 14px;font-size:13px}
input,textarea{width:100%;padding:12px 16px;background:#1e1e2e;border:1px solid #2d2d3d;border-radius:10px;color:#e2e8f0;font-family:'Inter',sans-serif;font-size:14px;transition:border .2s}
input:focus,textarea:focus{outline:none;border-color:#25d366;box-shadow:0 0 0 3px rgba(37,211,102,.1)}
label{display:block;font-size:13px;font-weight:500;color:#94a3b8;margin-bottom:6px}
.card{background:#1a1a27;border:1px solid #2d2d3d;border-radius:16px;padding:24px}
.form-group{margin-bottom:18px}
.alert-error{padding:12px 16px;border-radius:10px;font-size:13px;margin-bottom:16px;background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.2);color:#f87171}
.badge-green{display:inline-flex;align-items:center;gap:4px;padding:3px 10px;border-radius:20px;font-size:11px;font-weight:600;background:rgba(37,211,102,.15);color:#25d366}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
</style>
</head>
<body>${body}</body></html>`;
}

// ─── LANDING ──────────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  if (req.session.userId) return res.redirect('/dashboard');
  res.send(layout('Início', `
<style>
nav{position:fixed;top:0;left:0;right:0;z-index:50;padding:18px 40px;display:flex;justify-content:space-between;align-items:center;background:rgba(15,15,19,.85);backdrop-filter:blur(20px);border-bottom:1px solid rgba(255,255,255,.05)}
.logo{font-size:22px;font-weight:800;background:linear-gradient(135deg,#25d366,#128c7e);-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.hero{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:120px 24px 80px;position:relative}
.hero::before{content:'';position:absolute;top:0;left:50%;transform:translateX(-50%);width:900px;height:900px;background:radial-gradient(circle,rgba(37,211,102,.07) 0%,transparent 65%);pointer-events:none}
.hero h1{font-size:clamp(38px,6vw,72px);font-weight:800;line-height:1.1;margin-bottom:24px;letter-spacing:-2px}
.hero h1 span{background:linear-gradient(135deg,#25d366,#06d6a0);-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.hero p{font-size:18px;color:#64748b;max-width:520px;line-height:1.7;margin-bottom:40px}
.pill{display:inline-flex;align-items:center;gap:8px;background:rgba(37,211,102,.08);border:1px solid rgba(37,211,102,.2);padding:6px 16px;border-radius:20px;font-size:13px;color:#25d366;margin-bottom:28px;font-weight:500}
.cta-wrap{display:flex;gap:12px;flex-wrap:wrap;justify-content:center}
.features{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:20px;max-width:1100px;margin:80px auto;padding:0 24px}
.feat{background:#1a1a27;border:1px solid #2d2d3d;border-radius:20px;padding:28px;transition:all .3s}
.feat:hover{transform:translateY(-4px);border-color:rgba(37,211,102,.3);box-shadow:0 20px 40px rgba(0,0,0,.3)}
.feat-icon{font-size:36px;margin-bottom:14px}
.feat h3{font-size:17px;font-weight:700;margin-bottom:8px}
.feat p{font-size:13px;color:#64748b;line-height:1.6}
.pricing{max-width:900px;margin:0 auto 80px;padding:0 24px;text-align:center}
.pricing h2{font-size:40px;font-weight:800;margin-bottom:10px;letter-spacing:-1px}
.pricing > p{color:#64748b;margin-bottom:48px}
.plans{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:20px}
.plan{background:#1a1a27;border:1px solid #2d2d3d;border-radius:20px;padding:32px;text-align:left}
.plan.hot{border-color:#25d366;background:linear-gradient(135deg,#1a1a27,#0d2318)}
.plan-tag{font-size:12px;font-weight:700;color:#25d366;text-transform:uppercase;letter-spacing:1px;margin-bottom:12px}
.plan-price{font-size:46px;font-weight:800;margin-bottom:4px}
.plan-price span{font-size:15px;color:#64748b;font-weight:400}
.plan ul{list-style:none;margin:24px 0;display:flex;flex-direction:column;gap:10px}
.plan li{font-size:14px;color:#94a3b8;display:flex;align-items:center;gap:8px}
.plan li::before{content:'✓';color:#25d366;font-weight:700}
footer{text-align:center;padding:40px;color:#334155;font-size:13px;border-top:1px solid #1e1e2e;margin-top:40px}
</style>
<nav>
  <div class="logo">⚡ ZapDesk</div>
  <div style="display:flex;gap:10px">
    <a href="/login" class="btn btn-secondary btn-sm">Entrar</a>
    <a href="/register" class="btn btn-primary btn-sm">Começar grátis</a>
  </div>
</nav>

<section class="hero">
  <div class="pill">✨ Sem API Oficial · Conecte via QR Code</div>
  <h1>Atenda no WhatsApp<br>com toda sua <span>equipe</span></h1>
  <p>Múltiplos atendentes num único número. Conecte via QR Code em segundos e tenha um painel profissional de atendimento.</p>
  <div class="cta-wrap">
    <a href="/register" class="btn btn-primary" style="font-size:15px;padding:14px 28px">🚀 Começar grátis — 7 dias</a>
    <a href="/login" class="btn btn-secondary" style="font-size:15px;padding:14px 28px">Ver demo →</a>
  </div>
</section>

<div class="features">
  <div class="feat"><div class="feat-icon">📱</div><h3>QR Code em segundos</h3><p>Conecte qualquer número WhatsApp sem precisar de conta Business ou API Oficial. Só escanear.</p></div>
  <div class="feat"><div class="feat-icon">👥</div><h3>Equipe ilimitada</h3><p>Todos os atendentes respondem no mesmo número com histórico completo e sistema de filas.</p></div>
  <div class="feat"><div class="feat-icon">💬</div><h3>Painel profissional</h3><p>Interface moderna tipo app de chat. Rápida, bonita e fácil de usar por qualquer atendente.</p></div>
  <div class="feat"><div class="feat-icon">🏢</div><h3>Multi-empresa</h3><p>Cada cliente tem conta isolada com seus próprios números, atendentes e histórico.</p></div>
  <div class="feat"><div class="feat-icon">📊</div><h3>Histórico completo</h3><p>Todas as mensagens ficam salvas. Nunca perca o contexto de um cliente.</p></div>
  <div class="feat"><div class="feat-icon">🔔</div><h3>Tempo real</h3><p>Mensagens chegam e saem instantaneamente. Sem delay, sem perda.</p></div>
</div>

<section class="pricing">
  <h2>Planos simples</h2>
  <p>Sem surpresas. Cancele quando quiser.</p>
  <div class="plans">
    <div class="plan">
      <div class="plan-tag">Starter</div>
      <div class="plan-price">R$97<span>/mês</span></div>
      <ul><li>1 número WhatsApp</li><li>3 atendentes</li><li>Histórico 30 dias</li><li>Suporte email</li></ul>
      <a href="/register" class="btn btn-secondary" style="width:100%;justify-content:center">Começar</a>
    </div>
    <div class="plan hot">
      <div class="plan-tag">⭐ Profissional</div>
      <div class="plan-price">R$197<span>/mês</span></div>
      <ul><li>3 números WhatsApp</li><li>Atendentes ilimitados</li><li>Histórico completo</li><li>Suporte prioritário</li></ul>
      <a href="/register" class="btn btn-primary" style="width:100%;justify-content:center">Começar grátis</a>
    </div>
    <div class="plan">
      <div class="plan-tag">Enterprise</div>
      <div class="plan-price">R$497<span>/mês</span></div>
      <ul><li>Números ilimitados</li><li>Atendentes ilimitados</li><li>API própria</li><li>Suporte 24/7</li></ul>
      <a href="/register" class="btn btn-secondary" style="width:100%;justify-content:center">Falar com vendas</a>
    </div>
  </div>
</section>

<footer>© 2024 ZapDesk · Todos os direitos reservados · Produto independente, não afiliado ao WhatsApp Inc.</footer>
`));
});

// ─── AUTH ─────────────────────────────────────────────────────────────────────
function authPage(title, form, error = '') {
  return layout(title, `
<style>
.auth{min-height:100vh;display:grid;grid-template-columns:1fr 1fr}
.auth-l{background:linear-gradient(145deg,#111118,#0d2318);display:flex;flex-direction:column;justify-content:center;padding:60px;position:relative;overflow:hidden}
.auth-l::before{content:'';position:absolute;top:-200px;right:-200px;width:600px;height:600px;background:radial-gradient(circle,rgba(37,211,102,.1) 0%,transparent 70%)}
.auth-l .logo{font-size:24px;font-weight:800;background:linear-gradient(135deg,#25d366,#128c7e);-webkit-background-clip:text;-webkit-text-fill-color:transparent;margin-bottom:40px}
.auth-l h2{font-size:34px;font-weight:800;line-height:1.2;margin-bottom:16px}
.auth-l p{color:#64748b;font-size:15px;line-height:1.7}
.auth-l ul{margin-top:32px;list-style:none;display:flex;flex-direction:column;gap:12px}
.auth-l li{display:flex;align-items:center;gap:10px;font-size:14px;color:#94a3b8}
.auth-l li::before{content:'✓';color:#25d366;font-weight:700;font-size:16px}
.auth-r{display:flex;align-items:center;justify-content:center;padding:40px}
.auth-box{width:100%;max-width:400px}
.auth-box h1{font-size:28px;font-weight:800;margin-bottom:4px}
.auth-box .sub{color:#64748b;font-size:14px;margin-bottom:32px}
.divider{text-align:center;color:#334155;font-size:13px;margin:20px 0;position:relative}
.divider::before,.divider::after{content:'';position:absolute;top:50%;width:42%;height:1px;background:#1e1e2e}
.divider::before{left:0}.divider::after{right:0}
@media(max-width:768px){.auth{grid-template-columns:1fr}.auth-l{display:none}}
</style>
<div class="auth">
  <div class="auth-l">
    <div class="logo">⚡ ZapDesk</div>
    <h2>Atendimento profissional no WhatsApp</h2>
    <p>Conecte seu número via QR Code e deixe toda sua equipe atender num único painel.</p>
    <ul>
      <li>Sem API Oficial necessária</li>
      <li>Múltiplos atendentes simultaneamente</li>
      <li>Painel profissional e fácil de usar</li>
      <li>Histórico completo de conversas</li>
    </ul>
  </div>
  <div class="auth-r">
    <div class="auth-box">
      ${error ? `<div class="alert-error">⚠️ ${error}</div>` : ''}
      ${form}
    </div>
  </div>
</div>`);
}

app.get('/login', (req, res) => {
  if (req.session.userId) return res.redirect('/dashboard');
  res.send(authPage('Entrar', `
    <h1>Bem-vindo de volta</h1>
    <p class="sub">Entre na sua conta ZapDesk</p>
    <form method="POST" action="/login">
      <div class="form-group"><label>Email</label><input type="email" name="email" required placeholder="seu@email.com"/></div>
      <div class="form-group"><label>Senha</label><input type="password" name="password" required placeholder="••••••••"/></div>
      <button type="submit" class="btn btn-primary" style="width:100%;justify-content:center;padding:13px;font-size:15px;margin-top:4px">Entrar →</button>
    </form>
    <div class="divider">ou</div>
    <p style="text-align:center;font-size:13px;color:#64748b">Sem conta? <a href="/register" style="color:#25d366;font-weight:600">Criar gratuitamente</a></p>
    <div style="margin-top:20px;padding:12px 16px;background:rgba(37,211,102,.05);border:1px solid rgba(37,211,102,.1);border-radius:10px;font-size:12px;color:#64748b;text-align:center">
      💡 <b style="color:#25d366">Conta demo:</b> demo@zapdesk.com / 123456
    </div>
  `));
});

app.post('/login', async (req, res) => {
  const { email, password } = req.body;
  const user = await dbFindOne(db.users, { email });
  if (!user || !bcrypt.compareSync(password, user.password)) {
    return res.send(authPage('Entrar', `
      <h1>Bem-vindo de volta</h1><p class="sub">Entre na sua conta ZapDesk</p>
      <form method="POST" action="/login">
        <div class="form-group"><label>Email</label><input type="email" name="email" required value="${email}"/></div>
        <div class="form-group"><label>Senha</label><input type="password" name="password" required/></div>
        <button type="submit" class="btn btn-primary" style="width:100%;justify-content:center;padding:13px;font-size:15px">Entrar →</button>
      </form>
      <div class="divider">ou</div>
      <p style="text-align:center;font-size:13px;color:#64748b">Sem conta? <a href="/register" style="color:#25d366">Criar gratuitamente</a></p>
    `, 'Email ou senha incorretos.'));
  }
  req.session.userId = user._id;
  req.session.userName = user.name;
  res.redirect('/dashboard');
});

app.get('/register', (req, res) => {
  if (req.session.userId) return res.redirect('/dashboard');
  res.send(authPage('Criar Conta', `
    <h1>Criar conta grátis</h1>
    <p class="sub">7 dias gratuitos, sem cartão de crédito</p>
    <form method="POST" action="/register">
      <div class="form-group"><label>Seu nome</label><input type="text" name="name" required placeholder="João Silva"/></div>
      <div class="form-group"><label>Email</label><input type="email" name="email" required placeholder="joao@empresa.com"/></div>
      <div class="form-group"><label>Senha</label><input type="password" name="password" required placeholder="Mínimo 6 caracteres" minlength="6"/></div>
      <button type="submit" class="btn btn-primary" style="width:100%;justify-content:center;padding:13px;font-size:15px;margin-top:4px">Criar conta grátis 🚀</button>
    </form>
    <div class="divider">ou</div>
    <p style="text-align:center;font-size:13px;color:#64748b">Já tem conta? <a href="/login" style="color:#25d366;font-weight:600">Entrar</a></p>
  `));
});

app.post('/register', async (req, res) => {
  const { name, email, password } = req.body;
  const exists = await dbFindOne(db.users, { email });
  if (exists) return res.send(authPage('Criar Conta', `
    <h1>Criar conta grátis</h1><p class="sub">7 dias gratuitos</p>
    <form method="POST" action="/register">
      <div class="form-group"><label>Nome</label><input name="name" required value="${name}"/></div>
      <div class="form-group"><label>Email</label><input type="email" name="email" required value="${email}"/></div>
      <div class="form-group"><label>Senha</label><input type="password" name="password" required/></div>
      <button type="submit" class="btn btn-primary" style="width:100%;justify-content:center;padding:13px">Criar conta →</button>
    </form>
  `, 'Este email já está cadastrado.'));
  const user = await dbInsert(db.users, { _id: uuidv4(), name, email, password: bcrypt.hashSync(password, 10), plan: 'trial', createdAt: new Date().toISOString() });
  req.session.userId = user._id;
  req.session.userName = user.name;
  res.redirect('/dashboard');
});

app.get('/logout', (req, res) => { req.session.destroy(); res.redirect('/'); });

// ─── DASHBOARD ────────────────────────────────────────────────────────────────
function sidebarLayout(active, userName, content) {
  return layout(active, `
<style>
.app{display:grid;grid-template-columns:240px 1fr;min-height:100vh}
.sb{background:#13131f;border-right:1px solid #1e1e2e;padding:24px 12px;display:flex;flex-direction:column;gap:2px}
.sb-logo{font-size:20px;font-weight:800;background:linear-gradient(135deg,#25d366,#128c7e);-webkit-background-clip:text;-webkit-text-fill-color:transparent;padding:8px 12px;margin-bottom:16px}
.sb a{display:flex;align-items:center;gap:10px;padding:10px 14px;border-radius:10px;color:#64748b;font-size:14px;font-weight:500;text-decoration:none;transition:all .2s}
.sb a:hover,.sb a.on{background:#1e1e2e;color:#e2e8f0}
.sb a.on{color:#25d366}
.sb-bot{margin-top:auto;padding-top:16px;border-top:1px solid #1e1e2e}
.main{padding:40px;background:#0f0f13;overflow-y:auto}
</style>
<div class="app">
  <aside class="sb">
    <div class="sb-logo">⚡ ZapDesk</div>
    <a href="/dashboard" class="${active==='Dashboard'?'on':''}">🏠 Dashboard</a>
    <a href="/instances" class="${active==='Instâncias'?'on':''}">📱 Instâncias WhatsApp</a>
    <a href="/conversations" class="${active==='Atendimentos'?'on':''}">💬 Atendimentos</a>
    <a href="/team" class="${active==='Equipe'?'on':''}">👥 Equipe</a>
    <a href="/settings" class="${active==='Configurações'?'on':''}">⚙️ Configurações</a>
    <div class="sb-bot">
      <div style="padding:0 14px 10px">
        <div style="font-size:13px;font-weight:600">${userName}</div>
        <div style="font-size:11px;color:#64748b;margin-bottom:10px">Plano Trial</div>
        <a href="/logout" class="btn btn-secondary btn-sm" style="width:100%;justify-content:center">Sair</a>
      </div>
    </div>
  </aside>
  <main class="main">${content}</main>
</div>`);
}

app.get('/dashboard', requireAuth, async (req, res) => {
  const instances = await dbFind(db.instances, { userId: req.session.userId });
  const connected = instances.filter(i => i.status === 'connected').length;

  const cards = instances.length === 0 ? `
    <div style="text-align:center;padding:80px 40px;color:#334155">
      <div style="font-size:64px;margin-bottom:16px">📱</div>
      <h3 style="font-size:20px;font-weight:700;color:#64748b;margin-bottom:8px">Nenhum número conectado</h3>
      <p style="font-size:14px;color:#475569;margin-bottom:24px">Comece adicionando seu primeiro número de WhatsApp</p>
      <button onclick="document.getElementById('modal').style.display='flex'" class="btn btn-primary">📱 Conectar WhatsApp</button>
    </div>
  ` : `
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:20px">
      ${instances.map(i => `
      <div style="background:#1a1a27;border:1px solid ${i.status==='connected'?'rgba(37,211,102,.25)':'#2d2d3d'};border-radius:20px;padding:24px;transition:all .3s;position:relative">
        <button onclick="deleteInstance('${i._id}','${i.name}')" title="Remover" style="position:absolute;top:14px;right:14px;background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.2);color:#f87171;border-radius:8px;width:30px;height:30px;cursor:pointer;font-size:14px;display:flex;align-items:center;justify-content:center;z-index:2">✕</button>
        <a href="${i.status==='connected'?'/conversations?instance='+i._id:'/qr/'+i._id}" style="text-decoration:none;display:block">
          <div style="display:flex;align-items:flex-start;gap:10px;margin-bottom:16px;padding-right:28px">
            <span style="font-size:36px">📱</span>
            <div style="display:inline-flex;align-items:center;gap:5px;padding:3px 10px;border-radius:20px;font-size:11px;font-weight:600;background:${i.status==='connected'?'rgba(37,211,102,.15)':i.status==='connecting'?'rgba(251,191,36,.1)':'rgba(100,116,139,.1)'};color:${i.status==='connected'?'#25d366':i.status==='connecting'?'#fbbf24':'#64748b'};margin-top:8px">
              <div style="width:6px;height:6px;border-radius:50%;background:currentColor${i.status==='connecting'?';animation:pulse 2s infinite':''}"></div>
              ${i.status==='connected'?'Conectado':i.status==='connecting'?'Aguardando QR':'Desconectado'}
            </div>
          </div>
          <div style="font-size:16px;font-weight:700;margin-bottom:4px;color:#fff">${i.name}</div>
          <div style="font-size:13px;color:#64748b">${i.phone || 'Aguardando conexão'}</div>
          ${i.status!=='connected'?`<div style="margin-top:16px;padding:9px 14px;background:linear-gradient(135deg,#25d366,#128c7e);border-radius:10px;font-size:13px;font-weight:600;color:#fff;text-align:center">📱 Escanear QR Code</div>`:`<div style="margin-top:16px;font-size:12px;color:#64748b">Clique para ver atendimentos →</div>`}
        </a>
      </div>`).join('')}
    </div>
  `;

  res.send(sidebarLayout('Dashboard', req.session.userName, `
<style>
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:16px;margin-bottom:32px}
.stat{background:#1a1a27;border:1px solid #2d2d3d;border-radius:16px;padding:20px}
.stat-lbl{font-size:12px;color:#64748b;font-weight:500;text-transform:uppercase;letter-spacing:.5px}
.stat-val{font-size:32px;font-weight:800;margin:8px 0 4px}
.stat-sub{font-size:12px;color:#64748b}
.modal-bg{display:none;position:fixed;inset:0;background:rgba(0,0,0,.75);z-index:100;align-items:center;justify-content:center;backdrop-filter:blur(4px)}
.modal{background:#1a1a27;border:1px solid #2d2d3d;border-radius:24px;padding:36px;width:100%;max-width:440px}
</style>
<div style="font-size:26px;font-weight:800;margin-bottom:4px">Olá, ${req.session.userName.split(' ')[0]}! 👋</div>
<div style="color:#64748b;font-size:14px;margin-bottom:28px">Resumo da sua conta ZapDesk</div>
<div class="stats">
  <div class="stat"><div class="stat-lbl">Instâncias ativas</div><div class="stat-val" style="color:#25d366">${connected}</div><div class="stat-sub">de ${instances.length} configuradas</div></div>
  <div class="stat"><div class="stat-lbl">Conversas hoje</div><div class="stat-val" style="color:#818cf8">${connected>0?12:0}</div><div class="stat-sub">+3 vs ontem</div></div>
  <div class="stat"><div class="stat-lbl">Msgs enviadas</div><div class="stat-val" style="color:#fb923c">${connected>0?47:0}</div><div class="stat-sub">esta semana</div></div>
  <div class="stat"><div class="stat-lbl">Tempo médio</div><div class="stat-val" style="color:#f472b6">${connected>0?'4m':'—'}</div><div class="stat-sub">por atendimento</div></div>
</div>
<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:20px">
  <h2 style="font-size:18px;font-weight:700">Números de WhatsApp</h2>
  <button onclick="document.getElementById('modal').style.display='flex'" class="btn btn-primary btn-sm">+ Adicionar</button>
</div>
${cards}

<div class="modal-bg" id="modal" onclick="if(this===event.target)this.style.display='none'">
  <div class="modal">
    <h2 style="font-size:22px;font-weight:800;margin-bottom:6px">Adicionar WhatsApp</h2>
    <p style="color:#64748b;font-size:14px;margin-bottom:24px">Dê um nome para identificar este número</p>
    <form method="POST" action="/instances/create">
      <div class="form-group"><label>Nome da instância</label><input type="text" name="name" required placeholder="Ex: Vendas, Suporte, SAC..." autofocus/></div>
      <div style="display:flex;gap:10px;margin-top:8px">
        <button type="button" onclick="document.getElementById('modal').style.display='none'" class="btn btn-secondary" style="flex:1;justify-content:center">Cancelar</button>
        <button type="submit" class="btn btn-primary" style="flex:2;justify-content:center">Criar e ver QR Code →</button>
      </div>
    </form>
  </div>
  </div>
</div>
<script>
async function deleteInstance(id, name) {
  if (!confirm('Remover "' + name + '"? Isso desconectará o WhatsApp e apagará todas as conversas desta instância.')) return;
  const btn = document.querySelector('button[onclick*="' + id + '"]');
  if (btn) { btn.disabled = true; btn.textContent = '...'; }
  await fetch('/instances/delete/' + id, { method: 'POST' });
  window.location.reload();
}
</script>
`));
});

// ─── INSTANCES ────────────────────────────────────────────────────────────────
app.get('/instances', requireAuth, (req, res) => res.redirect('/dashboard'));

app.post('/instances/create', requireAuth, async (req, res) => {
  const { name } = req.body;
  const inst = await dbInsert(db.instances, { _id: uuidv4(), userId: req.session.userId, name, status: 'connecting', phone: null, createdAt: new Date().toISOString() });
  // Start real WPPConnect session (async — QR will be generated in background)
  wpp.startSession(inst._id, inst.name).catch(err => console.error('[WPP] startSession error:', err.message));
  res.redirect('/qr/' + inst._id);
});

app.post('/instances/delete/:id', requireAuth, async (req, res) => {
  const instId = req.params.id;
  const inst = await dbFindOne(db.instances, { _id: instId, userId: req.session.userId });
  if (inst) {
    wpp.disconnectSession(instId);
    
    // Cleanup FS stored sessions for this instance (if any)
    const fs = require('fs');
    const sessionPath = path.join(__dirname, 'sessions', instId);
    if (fs.existsSync(sessionPath)) fs.rmSync(sessionPath, { recursive: true, force: true });
    
    // Remove DB records
    await new Promise(r => db.instances.remove({ _id: instId }, {}, () => r()));
    
    // Remove associated conversations and messages
    const convs = await dbFind(db.conversations, { instanceId: instId });
    for (const c of convs) {
      await new Promise(r => db.messages.remove({ convId: c._id }, { multi: true }, () => r()));
    }
    await new Promise(r => db.conversations.remove({ instanceId: instId }, { multi: true }, () => r()));
  }
  res.json({ success: true });
});

// ─── QR PAGE ──────────────────────────────────────────────────────────────────
app.get('/qr/:id', requireAuth, async (req, res) => {
  const inst = await dbFindOne(db.instances, { _id: req.params.id, userId: req.session.userId });
  if (!inst) return res.redirect('/dashboard');

  res.send(layout('Conectar WhatsApp', `
<style>
.qr-pg{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:40px}
.qr-box{background:#1a1a27;border:1px solid #2d2d3d;border-radius:24px;padding:48px;max-width:500px;width:100%;text-align:center}
.qr-img{background:#fff;border-radius:16px;width:240px;height:240px;margin:0 auto 24px;display:flex;align-items:center;justify-content:center;padding:16px}
.steps{text-align:left;background:#13131f;border-radius:14px;padding:20px;margin-bottom:24px}
.step{display:flex;align-items:flex-start;gap:12px;margin-bottom:14px;font-size:13px;color:#94a3b8;line-height:1.5}
.step:last-child{margin:0}
.step-n{width:24px;height:24px;border-radius:50%;background:rgba(37,211,102,.15);color:#25d366;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center;flex-shrink:0}
.spinner{width:36px;height:36px;border:3px solid rgba(37,211,102,.2);border-top-color:#25d366;border-radius:50%;animation:spin 1s linear infinite;margin:0 auto}
</style>
<a href="/dashboard" class="btn btn-secondary btn-sm" style="position:fixed;top:24px;left:24px">← Voltar</a>
<div class="qr-pg">
  <div class="qr-box">
    <div style="font-size:12px;color:#25d366;font-weight:600;text-transform:uppercase;letter-spacing:1px;margin-bottom:10px">📱 ${inst.name}</div>
    <h1 style="font-size:24px;font-weight:800;margin-bottom:8px">Escanear QR Code</h1>
    <p style="color:#64748b;font-size:14px;margin-bottom:28px">Abra o WhatsApp no celular e escaneie este código</p>

    <div class="qr-img" id="qrWrap" style="flex-direction:column;gap:12px;">
      <div class="spinner"></div>
      <div style="font-size:11px;color:#64748b;text-align:center;padding:0 12px">Iniciando WhatsApp Web...<br>aguarde até 30 segundos</div>
    </div>

    <div id="statusLine" style="display:flex;align-items:center;justify-content:center;gap:8px;margin-bottom:24px;font-size:14px;color:#64748b">
      <div style="width:8px;height:8px;border-radius:50%;background:#64748b;animation:pulse 2s infinite"></div>
      Gerando QR Code real...
    </div>

    <div class="steps">
      <div class="step"><div class="step-n">1</div>Abra o <strong style="color:#e2e8f0">WhatsApp</strong> no seu celular</div>
      <div class="step"><div class="step-n">2</div>Toque em <strong style="color:#e2e8f0">Menu (⋮)</strong> → <strong style="color:#e2e8f0">Aparelhos conectados</strong></div>
      <div class="step"><div class="step-n">3</div>Toque em <strong style="color:#e2e8f0">Conectar um aparelho</strong></div>
      <div class="step"><div class="step-n">4</div>Aponte a câmera para o QR Code acima</div>
    </div>

    <div id="successBox" style="display:none;padding:24px;background:rgba(37,211,102,.05);border:1px solid rgba(37,211,102,.2);border-radius:16px;margin-bottom:20px">
      <div style="font-size:40px;margin-bottom:10px">✅</div>
      <div style="font-size:17px;font-weight:700;color:#25d366;margin-bottom:4px">WhatsApp Conectado!</div>
      <div style="font-size:13px;color:#64748b">Indo para o painel de atendimentos...</div>
    </div>

    <div id="loadingNote" style="margin-top:16px;font-size:12px;color:#475569;text-align:center">
      ⏳ Gerando QR Code real via WPPConnect... pode levar até 30 segundos.
    </div>
  </div>
</div>

<script>
// Poll for real QR Code every 2 seconds
const instId = '${inst._id}';
let pollTimer = setInterval(async () => {
  try {
    const r = await fetch('/api/qr-status/' + instId);
    const data = await r.json();
    if (data.qr) {
      document.getElementById('qrWrap').innerHTML = '<img src="' + data.qr + '" style="width:100%;height:100%;object-fit:contain"/>';
      document.getElementById('statusLine').innerHTML = '<div style="width:8px;height:8px;border-radius:50%;background:#fbbf24;animation:pulse 2s infinite;display:inline-block;margin-right:8px"></div> <span style="color:#fbbf24">Escaneie com seu celular</span>';
      document.getElementById('loadingNote').style.display = 'none';
    }
    if (data.status === 'connected') {
      clearInterval(pollTimer);
      document.getElementById('qrWrap').innerHTML = '<div style="font-size:60px">✅</div>';
      document.getElementById('statusLine').innerHTML = '<span style="color:#25d366;font-weight:600">✓ Conectado com sucesso!</span>';
      document.getElementById('successBox').style.display = 'block';
      document.getElementById('loadingNote').style.display = 'none';
      setTimeout(() => window.location.href = '/conversations?instance=' + instId, 2000);
    }
  } catch(e) {}
}, 2000);
</script>
`));
});

// Real QR/status polling endpoint
app.get('/api/qr-status/:id', requireAuth, async (req, res) => {
  const inst = await dbFindOne(db.instances, { _id: req.params.id, userId: req.session.userId });
  if (!inst) return res.status(404).json({ error: 'not found' });
  res.json({
    status: inst.status,
    qr: qrCodes[req.params.id] || null
  });
});

// Kept for demo mode (in case WPPConnect isn't running)
app.post('/instances/connect/:id', requireAuth, async (req, res) => {
  const phone = '+55 11 9' + Math.floor(1000 + Math.random() * 9000) + '-' + Math.floor(1000 + Math.random() * 9000);
  await dbUpdate(db.instances, { _id: req.params.id }, { $set: { status: 'connected', phone } });
  await seedDemoConversations(req.params.id);
  res.json({ success: true });
});

// ─── CONVERSATIONS ─────────────────────────────────────────────────────────────
app.get('/conversations', requireAuth, async (req, res) => {
  const { instance: instanceId, conv: convId } = req.query;
  const instances = await dbFind(db.instances, { userId: req.session.userId, status: 'connected' });
  if (!instances.length) return res.redirect('/dashboard');

  const activeInst = instanceId ? (instances.find(i => i._id === instanceId) || instances[0]) : instances[0];
  const convs = await dbFind(db.conversations, { instanceId: activeInst._id }, { lastMessageTime: -1 });
  const activeConv = convId ? (convs.find(c => c._id === convId) || convs[0]) : convs[0];
  const msgs = activeConv ? await dbFind(db.messages, { convId: activeConv._id }, { createdAt: 1 }) : [];

  if (activeConv) await dbUpdate(db.conversations, { _id: activeConv._id }, { $set: { unread: 0 } });

  const ago = d => { const s = (Date.now() - new Date(d).getTime()) / 1000; if (s < 60) return 'agora'; if (s < 3600) return Math.floor(s/60)+'m'; if (s < 86400) return Math.floor(s/3600)+'h'; return Math.floor(s/86400)+'d'; };
  const t = d => new Date(d).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

  res.send(layout('Atendimentos', `
<style>
.chat-app{display:grid;grid-template-columns:220px 300px 1fr;height:100vh;overflow:hidden}
.sb{background:#13131f;border-right:1px solid #1e1e2e;display:flex;flex-direction:column;padding:20px 10px}
.sb-logo{font-size:18px;font-weight:800;background:linear-gradient(135deg,#25d366,#128c7e);-webkit-background-clip:text;-webkit-text-fill-color:transparent;padding:6px 12px;margin-bottom:14px}
.nav a{display:flex;align-items:center;gap:8px;padding:9px 12px;border-radius:10px;color:#64748b;font-size:13px;font-weight:500;text-decoration:none;transition:all .2s}
.nav a:hover,.nav a.on{background:#1e1e2e;color:#e2e8f0}
.nav a.on{color:#25d366}
.cl{border-right:1px solid #1e1e2e;display:flex;flex-direction:column;overflow:hidden}
.cl-hd{padding:18px 16px;border-bottom:1px solid #1e1e2e}
.cl-items{flex:1;overflow-y:auto}
.ci{display:block;padding:14px 16px;border-bottom:1px solid #13131f;text-decoration:none;color:inherit;transition:background .2s}
.ci:hover{background:#1e1e2e}
.ci.on{background:#1e1e2e;border-left:3px solid #25d366}
.av{width:40px;height:40px;border-radius:50%;background:linear-gradient(135deg,#25d366,#128c7e);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:15px;color:#fff;flex-shrink:0}
.chat{display:flex;flex-direction:column;background:#0f0f13}
.chat-hd{padding:14px 20px;border-bottom:1px solid #1e1e2e;background:#13131f;display:flex;align-items:center;gap:12px}
.msgs{flex:1;overflow-y:auto;padding:20px;display:flex;flex-direction:column;gap:8px}
.msg{max-width:65%;padding:11px 14px;border-radius:16px;font-size:14px;line-height:1.5}
.mc{background:#1e1e2e;border-radius:4px 16px 16px 16px;align-self:flex-start}
.ma{background:linear-gradient(135deg,#25d366,#128c7e);color:#fff;border-radius:16px 4px 16px 16px;align-self:flex-end}
.msg-t{font-size:10px;opacity:.55;margin-top:3px}
.inp-area{padding:16px 20px;border-top:1px solid #1e1e2e;background:#13131f}
.inp-row{display:flex;gap:10px;align-items:flex-end}
.inp{flex:1;background:#1e1e2e;border:1px solid #2d2d3d;border-radius:12px;padding:11px 14px;color:#e2e8f0;font-size:14px;font-family:'Inter',sans-serif;resize:none;min-height:44px;max-height:120px}
.inp:focus{outline:none;border-color:#25d366}
.send{width:44px;height:44px;border-radius:12px;background:linear-gradient(135deg,#25d366,#128c7e);border:none;cursor:pointer;display:flex;align-items:center;justify-content:center;flex-shrink:0;transition:all .2s}
.send:hover{transform:scale(1.05)}
.inst-sel{background:#1e1e2e;border:1px solid #2d2d3d;border-radius:8px;padding:7px 10px;color:#e2e8f0;font-size:12px;width:100%}
::-webkit-scrollbar{width:4px}::-webkit-scrollbar-track{background:transparent}::-webkit-scrollbar-thumb{background:#2d2d3d;border-radius:2px}
</style>
<div class="chat-app">
  <aside class="sb">
    <div class="sb-logo">⚡ ZapDesk</div>
    <div class="nav">
      <a href="/dashboard">🏠 Dashboard</a>
      <a href="/instances">📱 Instâncias</a>
      <a href="/conversations" class="on">💬 Atendimentos</a>
      <a href="/team">👥 Equipe</a>
      <a href="/settings">⚙️ Config</a>
    </div>
    <div style="margin-top:auto;padding-top:14px;border-top:1px solid #1e1e2e">
      <div style="font-size:12px;font-weight:600;padding:0 12px 4px">${req.session.userName}</div>
      <div style="font-size:11px;color:#64748b;padding:0 12px 10px">Online</div>
      <a href="/logout" class="nav" style="display:flex;padding:9px 12px;border-radius:10px;color:#64748b;font-size:13px;font-weight:500;background:#1e1e2e;text-decoration:none">Sair</a>
    </div>
  </aside>

  <div class="cl">
    <div class="cl-hd">
      <div style="font-size:15px;font-weight:700;margin-bottom:4px">Conversas</div>
      <div style="font-size:11px;color:#64748b;margin-bottom:10px">${activeInst.name} · ${activeInst.phone}</div>
      <select class="inst-sel" onchange="window.location.href='/conversations?instance='+this.value">
        ${instances.map(i => `<option value="${i._id}" ${i._id===activeInst._id?'selected':''}>${i.name}</option>`).join('')}
      </select>
    </div>
    <div class="cl-items">
      ${convs.map(c => `
      <a href="/conversations?instance=${activeInst._id}&conv=${c._id}" class="ci ${activeConv&&activeConv._id===c._id?'on':''}">
        <div style="display:flex;gap:10px;align-items:center">
          <div class="av">${(c.contactName||c.contactPhone)[0].toUpperCase()}</div>
          <div style="flex:1;min-width:0">
            <div style="display:flex;justify-content:space-between;margin-bottom:2px">
              <span style="font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${c.contactName||c.contactPhone}</span>
              <span style="font-size:11px;color:#64748b;flex-shrink:0;margin-left:6px">${ago(c.lastMessageTime)}</span>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center">
              <span style="font-size:12px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:160px">${c.lastMessage||''}</span>
              ${c.unread>0?`<span style="background:#25d366;color:#000;font-size:10px;font-weight:700;padding:1px 6px;border-radius:10px;flex-shrink:0">${c.unread}</span>`:''}
            </div>
          </div>
        </div>
      </a>`).join('') || '<div style="padding:40px;text-align:center;color:#64748b;font-size:13px">Sem conversas</div>'}
    </div>
  </div>

  <div class="chat">
    ${activeConv ? `
    <div class="chat-hd">
      <div class="av" style="width:36px;height:36px;font-size:13px">${(activeConv.contactName||activeConv.contactPhone)[0].toUpperCase()}</div>
      <div style="flex:1">
        <div style="font-size:15px;font-weight:700">${activeConv.contactName||activeConv.contactPhone}</div>
        <div style="font-size:12px;color:#64748b">${activeConv.contactPhone}</div>
      </div>
      <div class="badge-green">● Online</div>
    </div>
    <div class="msgs" id="msgs">
      ${msgs.map(m => `
      <div style="display:flex;flex-direction:column;align-items:${m.sender==='agent'?'flex-end':'flex-start'}">
        <div class="msg ${m.sender==='agent'?'ma':'mc'}">${m.content}<div class="msg-t">${t(m.createdAt)}</div></div>
      </div>`).join('')}
    </div>
    <div class="inp-area">
      <div class="inp-row">
        <textarea class="inp" id="inp" placeholder="Digite sua mensagem... (Enter para enviar)" rows="1" onkeydown="if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();send()}"></textarea>
        <button class="send" onclick="send()">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.5"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
        </button>
      </div>
    </div>
    ` : `
    <div style="flex:1;display:flex;align-items:center;justify-content:center">
      <div style="text-align:center;color:#334155">
        <div style="font-size:56px;margin-bottom:14px">💬</div>
        <div style="font-size:17px;font-weight:700;color:#64748b">Selecione uma conversa</div>
      </div>
    </div>
    `}
  </div>
</div>

<script>
const msgs = document.getElementById('msgs');
if(msgs) msgs.scrollTop = msgs.scrollHeight;

async function send() {
  const inp = document.getElementById('inp');
  const text = inp.value.trim();
  if(!text) return;
  inp.value = '';
  const r = await fetch('/messages/send', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({convId:'${activeConv?activeConv._id:''}',content:text})});
  if(r.ok) {
    const d = document.createElement('div');
    d.style.cssText = 'display:flex;flex-direction:column;align-items:flex-end';
    d.innerHTML = \`<div class="msg ma">\${text}<div class="msg-t">\${new Date().toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})}</div></div>\`;
    msgs.appendChild(d);
    msgs.scrollTop = msgs.scrollHeight;
  }
}
</script>
`));
});

app.post('/messages/send', requireAuth, async (req, res) => {
  const { convId, content } = req.body;
  if (!convId || !content) return res.status(400).json({ error: 'missing' });
  // Save to DB
  await dbInsert(db.messages, { _id: uuidv4(), convId, content, sender: 'agent', createdAt: new Date().toISOString() });
  await dbUpdate(db.conversations, { _id: convId }, { $set: { lastMessage: content, lastMessageTime: new Date().toISOString() } });
  // Send via real WhatsApp if possible
  const conv = await dbFindOne(db.conversations, { _id: convId });
  if (conv) {
    const inst = await dbFindOne(db.instances, { _id: conv.instanceId });
    if (inst && inst.status === 'connected') {
      wpp.sendMessage(inst._id, conv.contactPhone, content).catch(e => console.error('[WPP] send error:', e.message));
    }
  }
  res.json({ success: true });
});

// ─── SIMPLE SECONDARY PAGES ───────────────────────────────────────────────────
app.get('/team', requireAuth, (req, res) => res.send(sidebarLayout('Equipe', req.session.userName, `
  <div style="font-size:26px;font-weight:800;margin-bottom:28px">Gerenciar Equipe</div>
  <div class="card" style="text-align:center;padding:60px">
    <div style="font-size:48px;margin-bottom:14px">👥</div>
    <h3 style="font-size:20px;margin-bottom:8px">Convide seus atendentes</h3>
    <p style="color:#64748b;font-size:14px;margin-bottom:24px">Disponível nos planos Profissional e Enterprise</p>
    <button class="btn btn-primary">Fazer upgrade →</button>
  </div>
`)));

app.get('/settings', requireAuth, async (req, res) => {
  const user = await dbFindOne(db.users, { _id: req.session.userId });
  res.send(sidebarLayout('Configurações', req.session.userName, `
    <div style="font-size:26px;font-weight:800;margin-bottom:28px">Configurações</div>
    <div class="card" style="max-width:560px">
      <h3 style="font-size:16px;font-weight:700;margin-bottom:20px">Informações da conta</h3>
      <div class="form-group"><label>Nome</label><input value="${user.name}" disabled/></div>
      <div class="form-group"><label>Email</label><input value="${user.email}" disabled/></div>
      <div class="form-group"><label>Plano atual</label><input value="TRIAL — 7 dias restantes" disabled/></div>
    </div>
    <div class="card" style="max-width:560px;margin-top:16px">
      <h3 style="font-size:16px;font-weight:700;margin-bottom:16px">Plano e cobrança</h3>
      <p style="color:#64748b;font-size:14px;margin-bottom:20px">Faça upgrade para liberar todas as funcionalidades.</p>
      <a href="/" class="btn btn-primary">Ver planos disponíveis →</a>
    </div>
  `));
});

// ─── WPP CALLBACKS (real WhatsApp events) ─────────────────────────────────────
wpp.setCallbacks({
  onQr: (instanceId, base64Qr) => {
    qrCodes[instanceId] = base64Qr;
  },
  onConnected: async (instanceId, phone) => {
    delete qrCodes[instanceId];
    await dbUpdate(db.instances, { _id: instanceId }, { $set: { status: 'connected', phone: phone || 'Conectado' } });
    console.log(`[ZapDesk] Instance ${instanceId} connected via real WhatsApp`);
  },
  onDisconnected: async (instanceId) => {
    delete qrCodes[instanceId];
    await dbUpdate(db.instances, { _id: instanceId }, { $set: { status: 'disconnected' } });
    console.log(`[ZapDesk] Instance ${instanceId} disconnected`);
  },
  onMessage: async (instanceId, msg) => {
    const phoneClean = msg.from.split('@')[0];

    // Find or create conversation
    let conv = await dbFindOne(db.conversations, { instanceId, contactPhone: phoneClean });
    if (!conv) {
      const lastTime = msg.isHistory && msg.historyMessages?.length
        ? new Date((msg.historyMessages[msg.historyMessages.length - 1].t || Date.now() / 1000) * 1000).toISOString()
        : new Date().toISOString();
      conv = await dbInsert(db.conversations, {
        _id: uuidv4(),
        instanceId,
        contactPhone: phoneClean,
        contactName: msg.name || phoneClean,
        lastMessage: msg.body,
        lastMessageTime: lastTime,
        unread: msg.isHistory ? 0 : 1,
      });
    } else if (!msg.isHistory) {
      await dbUpdate(db.conversations, { _id: conv._id }, {
        $set: { lastMessage: msg.body, lastMessageTime: new Date().toISOString() },
        $inc: { unread: 1 },
      });
    }

    if (msg.isHistory && msg.historyMessages?.length) {
      // Import historical messages (skip if already imported)
      const existingCount = await new Promise(res =>
        db.messages.count({ convId: conv._id }, (err, n) => res(n || 0))
      );
      if (existingCount === 0) {
        console.log(`[ZapDesk] Importing ${msg.historyMessages.length} history msgs for ${phoneClean}`);
        for (const hm of msg.historyMessages) {
          await dbInsert(db.messages, {
            _id: uuidv4(),
            convId: conv._id,
            content: hm.body,
            sender: hm.fromMe ? 'agent' : 'contact',
            createdAt: hm.t ? new Date(hm.t * 1000).toISOString() : new Date().toISOString(),
          });
        }
      }
    } else if (!msg.isHistory) {
      // Real-time new message
      await dbInsert(db.messages, {
        _id: uuidv4(),
        convId: conv._id,
        content: msg.body,
        sender: 'contact',
        createdAt: new Date().toISOString(),
      });
      console.log(`[ZapDesk] New message from ${phoneClean}: ${msg.body}`);
    }
  }
});

// ─── SEED DEMO ACCOUNT ────────────────────────────────────────────────────────
async function init() {
  const exists = await dbFindOne(db.users, { email: 'demo@zapdesk.com' });
  if (!exists) {
    const userId = uuidv4();
    await dbInsert(db.users, { _id: userId, name: 'Demo User', email: 'demo@zapdesk.com', password: bcrypt.hashSync('123456', 10), plan: 'professional', createdAt: new Date().toISOString() });
    const instId = uuidv4();
    await dbInsert(db.instances, { _id: instId, userId, name: 'WhatsApp Vendas', phone: '+55 11 9 8765-4321', status: 'connected', createdAt: new Date().toISOString() });
    await seedDemoConversations(instId);
    console.log('✅ Conta demo criada → demo@zapdesk.com / 123456');
  }
  app.listen(PORT, async () => {
    console.log(`\n🚀 ZapDesk rodando → http://localhost:${PORT}\n`);
    console.log(`   Landing page:   http://localhost:${PORT}/`);
    console.log(`   Login:          http://localhost:${PORT}/login`);
    console.log(`   Demo:           demo@zapdesk.com / 123456\n`);

    // Restore existing WPP sessions
    const activeInstances = await dbFind(db.instances, { status: { $in: ['connected', 'connecting'] }});
    if (activeInstances.length > 0) {
      console.log(`[ZapDesk] Restaurando ${activeInstances.length} sessões pendentes/conectadas do WhatsApp...`);
      for (const inst of activeInstances) {
        wpp.startSession(inst._id, inst.name).catch(e => console.error(`[WPP] Reconnect erro:`, e.message));
      }
    }
  });
}

init().catch(console.error);
