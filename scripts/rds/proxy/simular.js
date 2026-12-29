#!/usr/bin/env node
// Simula muitos requests na BIA para ver as conexoes do banco acabarem, com e sem RDS Proxy.
// Rode so em banco de estudo: a carga derruba a aplicacao de proposito.
const { existsSync } = require('fs');
const os = require('os');
const dns = require('dns');
const { spawnSync } = require('child_process');

const AJUDA = `
Quantos requests ao mesmo tempo? Exemplo:

  ./simular.js 140

Outros testes:
  ./simular.js 70 --pool 100             pool maior em cada task
  ./simular.js 100 --tasks 1 --pool 100  tudo em uma task só
  ./simular.js 130 --pesada              consulta que gasta CPU
  ./simular.js 130 --relatorio           consulta que gasta memória
  ./simular.js 300 --pinning             um SET prende cada conexão do proxy
  ./simular.js 10 --sem-tls              cliente sem criptografia
  --seg 60                               muda a duração (padrão: 30 segundos)

A carga vai para o DB_HOST do compose.yml. Para passar pelo RDS Proxy, troque o DB_HOST pelo endpoint dele.
Cada task atende 10 requests e tem pool de 5, como na BIA.
`;

const sair = (msg) => { console.error(msg); process.exit(1); };
const numero = (v) => (/^[1-9]\d*$/.test(v || '') ? Number(v) : sair(AJUDA));

// 1. O que foi pedido na linha de comando
const args = process.argv.slice(2);
const req = numero(args.shift());
let pool = 5, seg = 30, tasks = Math.ceil(req / 10), linhas = 0, pinning = false, semTls = false;
while (args.length) {
  const a = args.shift();
  if (a === '--pool') pool = numero(args.shift());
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

const { Client, Pool } = require('pg');
// Descobre o IP do banco uma vez so: as tasks de verdade ficam em maquinas diferentes, e aqui uma so estouraria o limite do DNS
const lookup = dns.lookup, ips = {};
dns.lookup = (h, op, cb) => {
  const chave = `${h} ${typeof op === 'function' ? '' : JSON.stringify(op)}`;
  ips[chave] ??= new Promise((ok) => lookup(h, typeof op === 'function' ? {} : op, (...r) => ok(r)));
  ips[chave].then((r) => (cb || op)(...r));
};
// Divide os requests entre as tasks; a sobra vai para as primeiras (50 em 20 tasks: 10 com 3 e 10 com 2)
const porTask = Array.from({ length: tasks }, (_, i) => Math.floor(req / tasks) + (i < req % tasks ? 1 : 0));
const conexoes = porTask.reduce((soma, n) => soma + Math.min(n, pool), 0);
const segundos = (ms) => `${(ms / 1000).toFixed(2).replace('.', ',')} s`;
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const local = (h) => /^(127\.0\.0\.1|localhost|database)$/.test(h); // banco local nao tem TLS
const tls = (h) => (local(h) ? false : { rejectUnauthorized: false });

// CPU da aplicacao: a da maquina ou a do Node, a maior. O Node usa um nucleo so e trava antes de a maquina chegar a 100%.
let cpus = os.cpus(), laco = performance.eventLoopUtilization();
function cpuDaAplicacao() {
  const antes = cpus, lacoAntes = laco;
  cpus = os.cpus(); laco = performance.eventLoopUtilization();
  const soma = (l, f) => l.reduce((s, c) => s + f(c.times), 0), tudo = (t) => t.user + t.nice + t.sys + t.idle + t.irq;
  const livre = (soma(cpus, (t) => t.idle) - soma(antes, (t) => t.idle)) / Math.max(1, soma(cpus, tudo) - soma(antes, tudo));
  return Math.round(Math.max(1 - livre, performance.eventLoopUtilization(laco, lacoAntes).utilization) * 100);
}

// Quem desistiu, pela mensagem de erro
const motivo = (m, cpu) => {
  if (/connection slots|too many clients/.test(m)) return 'o BANCO recusou: acabaram as conexões dele';
  if (/waiting to acquire/.test(m)) return 'o PROXY desistiu: o request passou do prazo na fila (borrow timeout)';
  if (/client connections to the proxy/.test(m)) return 'o PROXY recusou: passou do limite de conexões da aplicação com ele';
  if (/requires TLS/.test(m)) return 'o PROXY recusou: a conexão veio sem criptografia';
  if (/connection timeout|when trying to connect/.test(m)) return `a APLICAÇÃO desistiu: a conexão não abriu em 5 segundos${cpu >= 90 ? `, com a CPU dela em ${cpu}%` : ''}`;
  if (/statement timeout/.test(m)) return 'a consulta passou de 15 segundos';
  return null;
};

async function credenciais() {
  if (!env.DB_SECRET_NAME) return { user: env.DB_USER || 'postgres', password: env.DB_PWD };
  const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
  const sm = new SecretsManagerClient({ region: env.DB_REGION || 'us-east-1' });
  const s = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: env.DB_SECRET_NAME }))).SecretString);
  return { user: s.username, password: s.password };
}

async function main() {
  const host = env.DB_HOST, peloProxy = /\.proxy-/.test(host); // endpoint do RDS Proxy: nome.proxy-xxxx.regiao.rds.amazonaws.com
  const banco = local(host) ? 'Postgres local' : peloProxy ? 'RDS, pelo proxy' : 'RDS, direto';
  const s = (n, um, varios) => `${n} ${n === 1 ? um : varios}`;
  console.log(`\n${s(req, 'request', 'requests')} ao mesmo tempo, em ${s(tasks, 'task', 'tasks')}, com pool de ${pool}: até ${s(conexoes, 'conexão', 'conexões')}`);
  console.log(`Banco: ${banco} (${host})`);
  console.log(`Duração: ${seg} segundos\n`);
  const base = { port: Number(env.DB_PORT || 5432), database: 'bia', ...(await credenciais()), connectionTimeoutMillis: 5000 };

  // 2. O monitor conta as conexoes que o banco tem abertas. Abre antes da carga, senao fica sem vaga.
  const monitor = new Client({ ...base, host, ssl: tls(host) });
  monitor.on('error', () => {});
  let noBanco = null, contando = false;
  await monitor.connect();
  const max = Number((await monitor.query('SHOW max_connections')).rows[0].max_connections);

  // 3. Cada task tem o proprio pool, como na BIA. Cada request repete a consulta ate o tempo acabar.
  const [sql, valor] = linhas
    ? ['SELECT count(*) FROM (SELECT md5(g::text) x FROM generate_series(1, $1::int) g ORDER BY 1 OFFSET 0) s', linhas]
    : ['SELECT pg_sleep($1::float / 1000)', 200];
  const total = { ok: 0, erros: 0, pico: 0, p95: 0, cpu: 0, cpuNoErro: 0, mensagens: new Set() };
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
      ...(linhas && !peloProxy ? { statement_timeout: 15000 } : {}), // consulta travada nao segura o teste
    });
    p.on('error', () => {}); // conexao parada que caiu: o pool descarta e segue
    return p;
  });
  const requests = pools.flatMap((p, i) => Array.from({ length: porTask[i] }, () => request(p)));

  // 4. Uma linha por segundo na tela
  cpuDaAplicacao();
  const relogio = setInterval(async () => {
    const { ok, erros, tempos } = agora, cpu = cpuDaAplicacao();
    total.cpu = Math.max(total.cpu, cpu);
    if (erros) total.cpuNoErro = Math.max(total.cpuNoErro, cpu);
    agora = { ok: 0, erros: 0, tempos: [] };
    const p95 = tempos.sort((a, b) => a - b)[Math.floor(tempos.length * 0.95)] || 0;
    const app = pools.reduce((s, p) => s + p.totalCount, 0), t = Math.round((Date.now() - inicio) / 1000);
    if (!contando) {
      contando = true;
      const contagem = monitor.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname = 'bia' AND backend_type = 'client backend'")
        .then((r) => { noBanco = r.rows[0].n; total.pico = Math.max(total.pico, noBanco); contando = false; }, () => { contando = false; });
      await Promise.race([contagem, esperar(500)]);
    }
    total.p95 = Math.max(total.p95, p95);
    const col = (v, n) => String(v).padStart(n);
    const onde = peloProxy ? `conexões no proxy: ${col(app, 3)} | no banco` : 'conexões usadas no banco';
    console.log(`${col(t, 3)}s | ${onde}: ${col(noBanco ?? '-', 3)} de ${max} | req/s atendidos: ${col(ok, 4)} | req/s com erro: ${col(erros, 4)} | resposta: ${segundos(p95)} | CPU app: ${col(cpu, 3)}%`);
  }, 1000);
  await Promise.all([...requests, esperar(seg * 1000 + 500)]);
  clearInterval(relogio);

  const feitos = total.ok + total.erros;
  const erro = (total.erros / Math.max(1, feitos) * 100).toFixed(1).replace('.', ',');
  const motivos = new Set([...total.mensagens].map((m) => motivo(m, total.cpuNoErro)).filter(Boolean));
  const linhasDe = (nome, lista) => [...lista].map((t) => `\n  ${nome}${t}`).join('');
  console.log(`
RESULTADO
  Requests com erro:        ${erro}% (${total.erros} de ${feitos} requests)
  Conexões usadas no banco: ${total.pico ? `${total.pico} de ${max}` : 'não medido'}
  Tempo de resposta:        ${segundos(total.p95)} (os mais lentos)
  CPU da aplicação:         ${total.cpu}% no pico${linhasDe('Mensagem de erro:         ', total.mensagens)}${linhasDe('Motivo:                   ', motivos)}
`);
  process.exit(0);
}

main().catch((e) => sair(`Erro: ${e.message}`));
