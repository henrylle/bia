#!/usr/bin/env node
// Simulador de pico de conexões no banco da BIA (lab RDS Proxy).
//
// Cada "tarefa" imita uma task do ECS: tem o próprio pool (o Sequelize da BIA usa max 5).
// No modo sem-pool, cada requisição abre e fecha a própria conexão, como uma Lambda sem reuso.
// O script grava uma linha NDJSON por segundo, que o desenho interativo consegue reproduzir.
//
// Para o dia a dia use o simular.sh. Exemplos diretos (rodar na EC2 bia-dev, dentro da VPC):
//   node simular-conexoes.js --cenario pico --alvo $DB_HOST --tarefas 30 --pool 5 --duracao 60
//   node simular-conexoes.js --cenario pico --alvo $DB_PROXY_HOST --monitor $DB_HOST --tarefas 30 --pool 5
//   node simular-conexoes.js --cenario sem-pool --alvo $DB_HOST --concorrencia 150
//   node simular-conexoes.js --cenario pico --alvo $DB_PROXY_HOST --monitor $DB_HOST --pinning
//
// Credenciais: DB_SECRET_NAME (secret do RDS) ou DB_USER/DB_PWD.

const { Client, Pool } = require('pg');
const fs = require('fs');

const arg = (nome, padrao) => {
  const i = process.argv.indexOf(`--${nome}`);
  if (i === -1) return padrao;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

const cfg = {
  cenario: arg('cenario', 'pico'),          // pico | estavel | sem-pool
  alvo: arg('alvo', process.env.DB_HOST),   // endpoint usado pela aplicação (RDS ou proxy)
  monitor: arg('monitor', null),            // endpoint direto do RDS, para contar conexões reais
  tarefas: Number(arg('tarefas', 1)),       // tasks no fim da rampa
  tarefasIniciais: Number(arg('tarefas-iniciais', 1)),
  rampa: Number(arg('rampa', 20)),          // segundos para ir de iniciais até tarefas
  pool: Number(arg('pool', 5)),             // max do pool por tarefa
  reqPorTarefa: Number(arg('req-por-tarefa', 10)), // requisições simultâneas chegando em cada task (independe do pool)
  concorrencia: Number(arg('concorrencia', 100)), // só sem-pool
  trabalhoMs: Number(arg('trabalho-ms', 200)),    // tempo de cada query (pg_sleep)
  duracao: Number(arg('duracao', 60)),
  timeoutMs: Number(arg('timeout-ms', 5000)),
  pinning: Boolean(arg('pinning', false)),  // SET de sessão em toda conexão: fixa a conexão no proxy
  semTls: Boolean(arg('sem-tls', false)),
  pesada: Number(arg('pesada', 0)),         // linhas que cada query ordena (0 = só pg_sleep). Gasta CPU e memória do banco
  saida: arg('saida', null),
};

if (!cfg.alvo) { console.error('Informe --alvo (endpoint do RDS ou do proxy).'); process.exit(1); }

async function credenciais() {
  if (process.env.DB_SECRET_NAME) {
    const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
    const sm = new SecretsManagerClient({ region: process.env.DB_REGION || 'us-east-1' });
    const r = await sm.send(new GetSecretValueCommand({ SecretId: process.env.DB_SECRET_NAME }));
    const s = JSON.parse(r.SecretString);
    return { user: s.username, password: s.password };
  }
  return { user: process.env.DB_USER || 'postgres', password: process.env.DB_PWD };
}

const stats = { ok: 0, erros: 0, tipos: {}, lat: [] };
let emVoo = 0;
const t0 = Date.now();
const fim = t0 + cfg.duracao * 1000;
const saida = cfg.saida ? fs.createWriteStream(cfg.saida) : null;

function tipoErro(e) {
  const m = `${e.code || ''} ${e.message || ''}`;
  if (/57P0[123]|crash of another|recovery mode|starting up|shutting down/i.test(m)) return 'banco_reiniciou';
  if (/53300|too many clients|remaining connection slots/i.test(m)) return 'banco_cheio';
  if (/waiting to acquire database connection/i.test(m)) return 'proxy_borrow_timeout';
  if (/timeout|timed out/i.test(m)) return 'timeout';
  if (/ssl|tls|encryption/i.test(m)) return 'tls';
  if (/ECONNRESET|terminat|Connection terminated/i.test(m)) return 'conexao_derrubada';
  if (/password|authentication/i.test(m)) return 'autenticacao';
  return 'outro';
}

function registrar(inicio, erro) {
  if (erro) {
    stats.erros++;
    const t = tipoErro(erro);
    stats.tipos[t] = (stats.tipos[t] || 0) + 1;
    if (!stats.exemplos) stats.exemplos = {};
    stats.exemplos[t] = stats.exemplos[t] || erro.message;
  } else {
    stats.ok++;
    stats.lat.push(Date.now() - inicio);
  }
}

const sql = cfg.pesada
  ? 'SELECT count(*) FROM (SELECT md5(g::text) x FROM generate_series(1, $1::int) g ORDER BY 1 OFFSET 0) s'
  : 'SELECT pg_sleep($1::float / 1000)';
const parametro = cfg.pesada || cfg.trabalhoMs;

const local = (h) => /^(127\.0\.0\.1|localhost)$/.test(h);   // banco local nao tem TLS

async function main() {
  const cred = await credenciais();
  const base = {
    host: cfg.alvo, port: Number(process.env.DB_PORT || 5432), database: 'bia', ...cred,
    ssl: cfg.semTls || local(cfg.alvo) ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: cfg.timeoutMs,
    ...(cfg.pesada && !cfg.monitor ? { statement_timeout: 15000 } : {}), // query travada em swap nao segura o teste (nao mandar ao proxy)
  };

  // O monitor abre ANTES do pico, senão ele mesmo fica sem vaga quando o banco lota.
  let monitor = null, maxConn = null;
  const hostMonitor = cfg.monitor || cfg.alvo;
  try {
    monitor = new Client({ ...base, host: hostMonitor, ssl: local(hostMonitor) ? false : { rejectUnauthorized: false } });
    await monitor.connect();
    maxConn = Number((await monitor.query('SHOW max_connections')).rows[0].max_connections);
  } catch (e) { console.error('Monitor sem conexão:', e.message); monitor = null; }

  const pools = [];
  const totais = [];
  const workers = [];

  function novaTarefa() {
    const pool = new Pool({ ...base, max: cfg.pool, idleTimeoutMillis: 10000 });
    pool.on('error', () => {}); // erro em conexão ociosa: o pool descarta e segue
    if (cfg.pinning) pool.on('connect', (c) => c.query("SET application_name = 'bia-lab'").catch(() => {}));
    pools.push(pool);
    for (let i = 0; i < cfg.reqPorTarefa; i++) workers.push(loopPool(pool));
  }

  async function loopPool(pool) {
    while (Date.now() < fim) {
      const inicio = Date.now();
      emVoo++;
      try { await pool.query(sql, [parametro]); registrar(inicio); }
      catch (e) { registrar(inicio, e); await esperar(200); }
      finally { emVoo--; }
    }
  }

  async function loopSemPool() {
    while (Date.now() < fim) {
      const inicio = Date.now();
      const c = new Client(base);
      c.on('error', () => {});
      emVoo++;
      try {
        await c.connect();
        if (cfg.pinning) await c.query("SET application_name = 'bia-lab'");
        await c.query(sql, [parametro]);
        registrar(inicio);
      } catch (e) { registrar(inicio, e); await esperar(200); }
      finally { emVoo--; await c.end().catch(() => {}); }
    }
  }

  if (cfg.cenario === 'sem-pool') {
    for (let i = 0; i < cfg.concorrencia; i++) workers.push(loopSemPool());
  } else {
    const iniciais = cfg.cenario === 'estavel' ? cfg.tarefas : cfg.tarefasIniciais;
    for (let i = 0; i < iniciais; i++) novaTarefa();
  }

  const relogio = setInterval(async () => {
    const t = Math.round((Date.now() - t0) / 1000);
    // rampa: autoscaling do ECS subindo tasks
    if (cfg.cenario === 'pico' && pools.length < cfg.tarefas) {
      const alvo = Math.min(cfg.tarefas, Math.ceil(cfg.tarefasIniciais + (cfg.tarefas - cfg.tarefasIniciais) * t / cfg.rampa));
      while (pools.length < alvo) novaTarefa();
    }
    let banco = null;
    if (monitor) {
      try {
        const r = await monitor.query(
          "SELECT count(*)::int total, count(*) FILTER (WHERE state = 'active')::int ativas FROM pg_stat_activity WHERE datname = 'bia' AND backend_type = 'client backend'");
        banco = r.rows[0];
      } catch { /* monitor caiu */ }
    }
    const lat = stats.lat.sort((a, b) => a - b);
    const p = (q) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * q))] : null);
    const linha = {
      t, cenario: cfg.cenario, alvo: cfg.monitor ? 'proxy' : 'rds', pinning: cfg.pinning,
      tarefas: pools.length, poolPorTarefa: cfg.pool,
      conexoesPedidasPelaApp: cfg.cenario === 'sem-pool' ? cfg.concorrencia : pools.reduce((s, p) => s + p.totalCount, 0),
      emVoo, ok: stats.ok, erros: stats.erros, tipos: { ...stats.tipos },
      p50: p(0.5), p95: p(0.95),
      conexoesNoBanco: banco ? banco.total : null, ativasNoBanco: banco ? banco.ativas : null, maxConnections: maxConn,
    };
    stats.ok = 0; stats.erros = 0; stats.tipos = {}; stats.lat = [];
    totais.push(linha);
    if (saida) saida.write(JSON.stringify(linha) + '\n');
    console.error(`t=${String(t).padStart(3)}s tarefas=${String(linha.tarefas).padStart(3)} app=${String(linha.conexoesPedidasPelaApp).padStart(4)} banco=${String(linha.conexoesNoBanco ?? '-').padStart(4)}/${maxConn ?? '-'} ok=${String(linha.ok).padStart(4)} erros=${String(linha.erros).padStart(4)} p95=${linha.p95 ?? '-'}ms ${JSON.stringify(linha.tipos)}`);
  }, 1000);

  await Promise.all(workers.concat([esperar(cfg.duracao * 1000 + 500)]));
  clearInterval(relogio);

  const soma = (k) => totais.reduce((s, l) => s + l[k], 0);
  const resumo = {
    resumo: true, cenario: cfg.cenario, alvo: cfg.monitor ? 'proxy' : 'rds', pinning: cfg.pinning,
    tarefas: cfg.tarefas, pool: cfg.pool, ok: soma('ok'), erros: soma('erros'),
    taxaErro: +(soma('erros') / Math.max(1, soma('ok') + soma('erros')) * 100).toFixed(1),
    picoConexoesNoBanco: Math.max(0, ...totais.map((l) => l.conexoesNoBanco || 0)),
    maxConnections: maxConn,
    p95Max: Math.max(0, ...totais.map((l) => l.p95 || 0)),
    tipos: totais.reduce((a, l) => { for (const [k, v] of Object.entries(l.tipos)) a[k] = (a[k] || 0) + v; return a; }, {}),
    exemplos: stats.exemplos || {},
  };
  if (saida) saida.end(JSON.stringify(resumo) + '\n');
  console.log(JSON.stringify(resumo, null, 2));
  await Promise.all(pools.map((p) => p.end().catch(() => {})));
  if (monitor) await monitor.end().catch(() => {});
  process.exit(0);
}

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
main().catch((e) => { console.error(e); process.exit(1); });
