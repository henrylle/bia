# RDS Proxy: simulador de conexões

Mostra as conexões do banco acabando quando a BIA escala, e a mesma carga passando pelo RDS Proxy.

> Rode só em banco de estudo. A carga ocupa todas as conexões, e a aplicação passa a responder erro 500.

## Antes de rodar

Rode de uma máquina que alcance o banco, como a EC2 `bia-dev`, a partir da pasta da BIA.

1. Copie o script para a raiz do projeto:

```bash
cp scripts/rds/proxy/simular.js .
```

2. No `compose.yml`, em `environment` do serviço `server`, troque o `DB_HOST` e informe o secret:

```yaml
      DB_HOST: endpoint-do-banco
      DB_SECRET_NAME: nome-do-secret
      DB_REGION: us-east-1
```

3. Suba a BIA. O build leva o script para dentro do container. Repita sempre que mudar o `compose.yml`:

```bash
docker compose up -d --build
```

- Com `DB_SECRET_NAME`, o usuário e a senha vêm do secret. Sem secret, informe `DB_USER` e `DB_PWD`.
- A carga vai para o `DB_HOST`. Depois de criar o proxy, troque o `DB_HOST` pelo endpoint dele e suba a BIA de novo: a BIA e o teste passam pelo proxy.
- Não faça commit do `compose.yml` com os seus endpoints.

## Rotinas

| Comando | O que mostra |
|---|---|
| `./simular.js 20` | banco folgado |
| `./simular.js 130` | banco no limite |
| `./simular.js 140` | acabam as conexões |
| `./simular.js 70 --pool 100` | pool maior quebra antes |
| `./simular.js 300 --pool 2` | pool menor troca erro por espera |
| `./simular.js 300` | muito erro direto no banco; com o `DB_HOST` no proxy, a mesma carga passa |
| `./simular.js 300 --pinning` | no proxy, conexões presas a um cliente |
| `./simular.js 10 --sem-tls` | proxy com TLS obrigatório recusa o cliente |

Os pontos de quebra valem para um `db.t4g.micro` com PostgreSQL 17 (`max_connections` 79, 70 para a aplicação).
Em outra instância, o número muda. No Postgres do compose (`DB_HOST: database`), são 100 vagas.

## Lendo o resultado

Cada linha mostra o que aconteceu naquele segundo.

- **Conexões usadas no banco** (ou só **no banco**, pelo proxy)**:** quantas estão abertas, do total de `max_connections`. Inclui 1 do próprio teste, que faz a contagem.
- **req/s atendidos:** quantos tiveram resposta naquele segundo. Cada request simultâneo repete a consulta sem parar, então 50 ao mesmo tempo, a 0,2 s cada, dão uns 250 req/s.
- **req/s com erro:** quantos falharam naquele segundo.
- **Resposta:** tempo dos requests mais lentos.
- **Conexões no proxy:** quantas a aplicação abriu. Só aparece quando o `DB_HOST` é o do proxy.
- **CPU app:** da máquina onde o teste roda, que faz o papel de todas as tasks. Perto de 100%, o gargalo é a aplicação.
- **Motivo:** quem desistiu ou recusou: o banco, o proxy ou a aplicação.
- **Mensagem de erro:** pode vir do banco, do proxy ou da própria aplicação, que desiste de conectar depois de 5 segundos.
