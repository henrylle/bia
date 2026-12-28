# RDS Proxy: simulador de conexões

Mostra as conexões do banco acabando quando a BIA escala, e a mesma carga passando pelo RDS Proxy.

> Rode só em banco de estudo. A carga ocupa todas as conexões, e a aplicação passa a responder erro 500.

## Antes de rodar

Rode de uma máquina que alcance o banco, como a EC2 `bia-dev`, a partir da pasta da BIA:

```bash
npm install
export DB_HOST=endpoint-do-banco
export DB_SECRET_NAME='nome-do-secret'
export DB_PROXY_HOST=endpoint-do-proxy
```

- Use aspas simples no nome do secret: os criados pelo RDS têm `!`, que o terminal interpreta.
- Sem secret, informe `DB_USER` e `DB_PWD` no lugar de `DB_SECRET_NAME`.
- `DB_PROXY_HOST` só é necessário depois de criar o proxy.

## Rotinas

| Comando | O que mostra |
|---|---|
| `./scripts/rds/proxy/simular.sh 20` | banco folgado |
| `./scripts/rds/proxy/simular.sh 130` | banco no limite |
| `./scripts/rds/proxy/simular.sh 140` | acabam as conexões |
| `./scripts/rds/proxy/simular.sh 70 --pool 100` | pool maior quebra antes |
| `./scripts/rds/proxy/simular.sh 300 --pool 2` | pool menor troca erro por espera |
| `./scripts/rds/proxy/simular.sh 300 proxy` | mesma carga pelo RDS Proxy |
| `./scripts/rds/proxy/simular.sh 300 proxy --pinning` | conexões presas a um cliente |
| `./scripts/rds/proxy/simular.sh 10 proxy --sem-tls` | proxy com TLS obrigatório recusa o cliente |

Os pontos de quebra valem para um `db.t4g.micro` com PostgreSQL 17 (`max_connections` 79, 70 para a aplicação).
Em outra instância, o número muda.

## Lendo o resultado

- `erro_%`: requests que falharam.
- `conexoes_no_banco` e `max_connections`: quanto do limite foi usado.
- `p95_ms`: tempo de resposta dos requests mais lentos.
- `mensagem`: o erro que o banco ou o proxy devolveu.
