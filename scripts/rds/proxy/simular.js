#!/usr/bin/env node
// Simula muitos requests na BIA para ver as conexoes do banco acabarem, com e sem RDS Proxy.
// Rode so em banco de estudo: a carga derruba a aplicacao de proposito.
const { existsSync } = require('fs');
const { spawnSync } = require('child_process');

const AJUDA = `
Quantos requests ao mesmo tempo? Exemplo:

  ./simular.js 140

Outros testes:
  ./simular.js 300 proxy                 a mesma carga, passando pelo RDS Proxy
  ./simular.js 70 --pool 100             pool maior em cada task
  ./simular.js 100 --tasks 1 --pool 100  tudo em uma task só
  ./simular.js 130 --pesada              consulta que gasta CPU
  ./simular.js 130 --relatorio           consulta que gasta memória
  ./simular.js 300 proxy --pinning       um SET prende cada conexão do proxy
  ./simular.js 10 proxy --sem-tls        cliente sem criptografia
  --seg 60                               muda a duração (padrão: 30 segundos)

Cada task atende 10 requests e tem pool de 5, como na BIA.
`;

const sair = (msg) => { console.error(msg); process.exit(1); };
const numero = (v) => (/^[1-9]\d*$/.test(v || '') ? Number(v) : sair(AJUDA));

// 1. O que foi pedido na linha de comando
const args = process.argv.slice(2);
const req = numero(args.shift());
let alvo = 'rds', pool = 5, seg = 30, tasks = Math.ceil(req / 10), linhas = 0, pinning = false, semTls = false;
while (args.length) {
  const a = args.shift();
  if (a === 'rds' || a === 'proxy') alvo = a;
  else if (a === '--pool') pool = numero(args.shift());
  else if (a === '--tasks') tasks = numero(args.shift());
  else if (a === '--seg') seg = numero(args.shift());
  else if (a === '--pesada') linhas = 10000;
  else if (a === '--relatorio') linhas = 100000;
  else if (a === '--pinning') pinning = true;
  else if (a === '--sem-tls') semTls = true;
  else sair(AJUDA);
}

// Fora do container, roda a si mesmo dentro dele: e la que estao as variaveis do compose.yml
if (!existsSync('/.dockerenv') && existsSync(`${__dirname}/compose.yml`)) {
  const compose = (cmd, stdio) => spawnSync('docker', ['compose', 'exec', ...(process.stdout.isTTY ? [] : ['-T']), 'server', ...cmd], { cwd: __dirname, stdio }).status;
  if (compose(['test', '-f', 'simular.js'], 'ignore') !== 0) sair('A BIA não está no ar com este script. Rode antes: docker compose up -d --build');
  process.exit(compose(['node', 'simular.js', ...process.argv.slice(2)], 'inherit') ?? 1);
}

const env = process.env;
if (!env.DB_HOST) sair('Falta o DB_HOST. Copie este script para a raiz da BIA e preencha as variáveis no compose.yml');
if (!env.DB_SECRET_NAME && !env.DB_PWD) sair('Falta o DB_SECRET_NAME (ou DB_USER e DB_PWD) no compose.yml');
if (alvo === 'proxy' && !env.DB_PROXY_HOST) sair('Falta o DB_PROXY_HOST, com o endpoint do proxy, no compose.yml');

const { Client, Pool } = require('pg');
// Divide os requests entre as tasks; a sobra vai para as primeiras (50 em 20 tasks: 10 com 3 e 10 com 2)
const porTask = Array.from({ length: tasks }, (_, i) => Math.floor(req / tasks) + (i < req % tasks ? 1 : 0));
const conexoes = porTask.reduce((soma, n) => soma + Math.min(n, pool), 0);
const segundos = (ms) => `${(ms / 1000).toFixed(2).replace('.', ',')} s`;
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const local = (h) => /^(127\.0\.0\.1|localhost|database)$/.test(h); // banco local nao tem TLS
const tls = (h) => (local(h) ? false : { rejectUnauthorized: false });

async function credenciais() {
  if (!env.DB_SECRET_NAME) return { user: env.DB_USER || 'postgres', password: env.DB_PWD };
  const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
  const sm = new SecretsManagerClient({ region: env.DB_REGION || 'us-east-1' });
  const s = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: env.DB_SECRET_NAME }))).SecretString);
  return { user: s.username, password: s.password };
}

async function main() {
  const host = alvo === 'proxy' ? env.DB_PROXY_HOST : env.DB_HOST;
  const banco = local(host) ? 'Postgres local' : alvo === 'proxy' ? 'RDS, pelo proxy' : 'RDS, direto';
  const s = (n, um, varios) => `${n} ${n === 1 ? um : varios}`;
  console.log(`\n${s(req, 'request', 'requests')} ao mesmo tempo, em ${s(tasks, 'task', 'tasks')}, com pool de ${pool}: até ${s(conexoes, 'conexão', 'conexões')}`);
  console.log(`Banco: ${banco} (${host})`);
  console.log(`Duração: ${seg} segundos\n`);
  const base = { port: Number(env.DB_PORT || 5432), database: 'bia', ...(await credenciais()), connectionTimeoutMillis: 5000 };

  // 2. O monitor conta as conexoes direto no banco. Abre antes da carga, senao fica sem vaga.
  const monitor = new Client({ ...base, host: env.DB_HOST, ssl: tls(env.DB_HOST) });
  monitor.on('error', () => {});
  let max = '-', noBanco = null, contando = false;
  try {
    await monitor.connect();
    max = Number((await monitor.query('SHOW max_connections')).rows[0].max_connections);
  } catch (e) {
    if (alvo === 'rds') throw e;
    contando = true; // sem caminho direto ate o banco: roda pelo proxy, sem contar
    console.log(`Sem contar as conexões no banco: ${e.message}`);
  }

  // 3. Cada task tem o proprio pool, como na BIA. Cada request repete a consulta ate o tempo acabar.
  const [sql, valor] = linhas
    ? ['SELECT count(*) FROM (SELECT md5(g::text) x FROM generate_series(1, $1::int) g ORDER BY 1 OFFSET 0) s', linhas]
    : ['SELECT pg_sleep($1::float / 1000)', 200];
  const total = { ok: 0, erros: 0, pico: 0, p95: 0, mensagens: new Set() };
  let agora = { ok: 0, erros: 0, tempos: [] };
  const inicio = Date.now(), fim = inicio + seg * 1000;

  async function request(p) {
    while (Date.now() < fim) {
      const t = Date.now();
      try {
        await p.query(sql, [valor]);
        agora.ok++; total.ok++; agora.tempos.push(Date.now() - t);
      } catch (e) {
        agora.erros++; total.erros++; total.mensagens.add(e.message);
        await esperar(200);
      }
    }
  }
  const pools = Array.from({ length: tasks }, () => {
    const p = new Pool({
      ...base, host, max: pool, ssl: semTls ? false : tls(host),
      ...(pinning ? { verify: (c, pronto) => c.query("SET application_name = 'bia-lab'", (e) => pronto(e)) } : {}),
      ...(linhas && alvo === 'rds' ? { statement_timeout: 15000 } : {}), // consulta travada nao segura o teste
    });
    p.on('error', () => {}); // conexao parada que caiu: o pool descarta e segue
    return p;
  });
  const requests = pools.flatMap((p, i) => Array.from({ length: porTask[i] }, () => request(p)));

  // 4. Uma linha por segundo na tela
  const relogio = setInterval(async () => {
    const { ok, erros, tempos } = agora;
    agora = { ok: 0, erros: 0, tempos: [] };
    const p95 = tempos.sort((a, b) => a - b)[Math.floor(tempos.length * 0.95)] || 0;
    const app = pools.reduce((s, p) => s + p.totalCount, 0), t = Math.round((Date.now() - inicio) / 1000);
    if (!contando) {
      contando = true;
      const contagem = monitor.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname = 'bia' AND backend_type = 'client backend'")
        .then((r) => { noBanco = r.rows[0].n; total.pico = Math.max(total.pico, noBanco); contando = false; }, () => {});
      await Promise.race([contagem, esperar(500)]);
    }
    total.p95 = Math.max(total.p95, p95);
    const col = (v, n) => String(v).padStart(n);
    const proxy = alvo === 'proxy' ? `conexões no proxy: ${col(app, 3)} | ` : '';
    console.log(`${col(t, 3)}s | ${proxy}conexões usadas no banco: ${col(noBanco ?? '-', 3)} de ${max} | req/s atendidos: ${col(ok, 4)} | req/s com erro: ${col(erros, 4)} | tempo de resposta: ${segundos(p95)}`);
  }, 1000);
  await Promise.all([...requests, esperar(seg * 1000 + 500)]);
  clearInterval(relogio);

  const feitos = total.ok + total.erros;
  const erro = (total.erros / Math.max(1, feitos) * 100).toFixed(1).replace('.', ',');
  console.log(`
RESULTADO
  Requests com erro:        ${erro}% (${total.erros} de ${feitos} requests)
  Conexões usadas no banco: ${total.pico ? `${total.pico} de ${max}` : 'não medido'}
  Tempo de resposta:        ${segundos(total.p95)} (os mais lentos)${[...total.mensagens].map((m) => `\n  Mensagem do banco:        ${m}`).join('')}
`);
  process.exit(0);
}

main().catch((e) => sair(`Erro: ${e.message}`));
