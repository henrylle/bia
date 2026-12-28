#!/usr/bin/env bash
# Simula muitos requests na BIA para ver as conexoes do banco acabarem, com e sem RDS Proxy.
# Rode so em banco de estudo: a carga derruba a aplicacao de proposito.
#
# Uso: ./scripts/rds/proxy/simular.sh <requests ao mesmo tempo> [rds|proxy] [opcoes]
#   simular.sh 140                        14 tasks (1 a cada 10 requests), pool de 5
#   simular.sh 300 proxy                  a mesma aplicacao, passando pelo RDS Proxy
#   simular.sh 70 --pool 100              e se eu subir o pool?
#   simular.sh 100 --tasks 1 --pool 100   tudo em uma task so
#   simular.sh 130 --pesada               cada request ordena 10 mil linhas (CPU)
#   simular.sh 130 --relatorio            cada request ordena 100 mil linhas (memoria e swap)
#   simular.sh 300 proxy --pinning        um SET prende cada conexao do proxy
#   simular.sh 10 proxy --sem-tls         cliente sem criptografia
#   --seg N                               duracao em segundos (padrao 30)
#
# Variaveis: DB_HOST, DB_PROXY_HOST (so para "proxy") e DB_SECRET_NAME, ou DB_USER e DB_PWD.
set -euo pipefail
AQUI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
uso() { sed -n '5,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 1; }
falta() { echo "Falta: $1"; exit 1; }
num() { [[ "${1:-}" =~ ^[1-9][0-9]*$ ]] || uso; }
num "${1:-}"; req=$1; shift
alvo=rds; pool=5; seg=30; tasks=$(( (req + 9) / 10 )); X=()
while [ $# -gt 0 ]; do
  case $1 in
    rds|proxy) alvo=$1; shift ;;
    --pool)  num "${2:-}"; pool=$2; shift 2 ;;
    --tasks) num "${2:-}"; tasks=$2; shift 2 ;;
    --seg)   num "${2:-}"; seg=$2; shift 2 ;;
    --pesada)    X+=(--pesada 10000); shift ;;
    --relatorio) X+=(--pesada 100000); shift ;;
    --pinning|--sem-tls) X+=("$1"); shift ;;
    *) uso ;;
  esac
done
[ -n "${DB_HOST:-}" ] || falta "export DB_HOST=endpoint-do-banco"
[ -n "${DB_SECRET_NAME:-}${DB_PWD:-}" ] || falta "export DB_SECRET_NAME='nome-do-secret' (ou DB_USER e DB_PWD)"
[ -d "$AQUI/../../../node_modules/pg" ] || falta "rodar npm install na pasta da BIA"
if [ $alvo = proxy ]; then
  [ -n "${DB_PROXY_HOST:-}" ] || falta "export DB_PROXY_HOST=endpoint-do-proxy"
  X+=(--alvo "$DB_PROXY_HOST" --monitor "$DB_HOST")
else X+=(--alvo "$DB_HOST"); fi
por=$(( (req + tasks - 1) / tasks ))      # requests por task, arredondado para cima
abre=$(( por < pool ? por : pool ))       # o pool so abre o que a demanda pede
echo ">> $((por*tasks)) requests em $tasks tasks ($por por task), pool $pool: ate $((abre*tasks)) conexoes ($alvo, ${seg}s)"
node "$AQUI/simular-conexoes.js" --cenario estavel --tarefas "$tasks" --pool "$pool" --req-por-tarefa "$por" --duracao "$seg" "${X[@]}" \
  | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(JSON.stringify({ok:r.ok,erros:r.erros,"erro_%":r.taxaErro,conexoes_no_banco:r.picoConexoesNoBanco,max_connections:r.maxConnections,p95_ms:r.p95Max,mensagem:Object.values(r.exemplos||{})},null,2))'
