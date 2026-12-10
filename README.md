# Web Scraping Challenge

API REST que autentica em [Quotes to Scrape](https://quotes.toscrape.com/), percorre a paginação e persiste citações, autores e tags em SQLite.

## Tecnologias e arquitetura

- Node.js 22, JavaScript ESM e Fastify 5.
- `fetch` nativo com `tough-cookie` para manter a sessão autenticada e `htmlparser2` com `css-select` para ler o HTML.
- SQLite com `better-sqlite3`; os dados são normalizados em autores, citações, tags e uma relação muitos-para-muitos.
- Swagger UI em `/docs` e testes com `node:test`.
- A API registra cada coleta antes de enfileirá-la. Um worker serial em background processa as coletas sem manter a requisição HTTP aberta.

O fluxo está separado entre rotas HTTP, fila de execução, scraper/parser e repositório SQLite. Essa estrutura mantém a lógica de extração independente da API e facilita testar os fluxos sem acessar a plataforma real.

## Pré-requisitos

- Node.js 22 ou superior e npm para rodar localmente, ou Docker com Docker Compose para rodar em contêiner.
- `curl` e `jq` para seguir os exemplos da API no terminal. O Swagger também permite testar a API pelo navegador.
- Acesso à rede para acessar Quotes to Scrape durante uma coleta real.

## Configuração

Na raiz do repositório, crie o `.env` a partir do modelo.

```bash
test -f .env || cp .env.example .env
```

Para testar no Quotes to Scrape, preencha `SCRAPER_USERNAME` e `SCRAPER_PASSWORD` no `.env` com valores fictícios, como `demo` e `demo-password`. Se algum deles estiver vazio, a API inicia normalmente e as coletas terminam com o erro `CREDENTIALS_MISSING`. Mantenha o arquivo `.env` fora do Git.

## Execução local

```bash
npm ci
npm start
```

A API fica em `http://localhost:3000` e a documentação interativa em `http://localhost:3000/docs`. Mantenha o servidor em execução e use outro terminal para testar a API. Para desenvolvimento com reinício automático, use `npm run dev`.

## Execução com Docker Compose

Com o `.env` configurado, execute o comando na raiz do repositório. As duas formas de execução usam a porta 3000 por padrão. Encerre a execução local antes de iniciar o Compose nessa porta.

```bash
docker compose up --build
```

O Compose fixa `HOST=0.0.0.0`, `PORT=3000` e `DB_PATH=/data/scraper.sqlite` no contêiner. O SQLite fica em um volume nomeado, e o health check consulta `/health`. Use outro terminal para testar a API. Execute `docker compose down` para encerrar o serviço e manter o banco para a próxima inicialização.

## Variáveis de ambiente

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Interface de rede da API. |
| `PORT` | `3000` | Porta HTTP. |
| `DB_PATH` | `./data/scraper.sqlite` | Caminho do banco SQLite. |
| `SCRAPER_BASE_URL` | `https://quotes.toscrape.com` | URL base da plataforma. |
| `SCRAPER_USERNAME` | vazio | Usuário de teste; necessário para iniciar scraping. |
| `SCRAPER_PASSWORD` | vazio | Senha de teste; necessário para iniciar scraping. |
| `SCRAPER_TIMEOUT_MS` | `10000` | Timeout de cada requisição externa. |
| `SCRAPER_RETRIES` | `3` | Número máximo de retries para erros transitórios. |
| `SCRAPER_DELAY_MS` | `250` | Intervalo entre páginas. |
| `LOG_LEVEL` | `info` | Nível dos logs estruturados. |

Tokens CSRF e cookies são obtidos em cada execução e mantidos na sessão do scraper; nenhum deles é configurado manualmente. Senhas, cookies e tokens não são registrados nos logs.

## API

Execute os blocos a seguir no mesmo terminal. Ajuste `BASE_URL` se estiver usando outra porta local.

```bash
BASE_URL=http://localhost:3000
curl -fsS "$BASE_URL/health" | jq .
```

### Iniciar uma coleta

```bash
START_RESPONSE=$(curl -fsS -X POST "$BASE_URL/scraping")
printf '%s\n' "$START_RESPONSE" | jq .
RUN_URL=$(printf '%s\n' "$START_RESPONSE" | jq -er '.statusUrl')
```

Resposta `202 Accepted`:

```json
{
  "id": "9a75dc85-9d36-48cc-8f4f-e0cad3c27b28",
  "status": "queued",
  "statusUrl": "/scraping/9a75dc85-9d36-48cc-8f4f-e0cad3c27b28"
}
```

### Consultar o status

Use o endereço retornado pela API para acompanhar a coleta por até um minuto.

```bash
for attempt in $(seq 1 60); do
  RUN_RESPONSE=$(curl -fsS "$BASE_URL$RUN_URL") || break
  case "$(printf '%s\n' "$RUN_RESPONSE" | jq -r '.status')" in
    completed|failed) break ;;
  esac
  sleep 1
done
printf '%s\n' "$RUN_RESPONSE" | jq .
```

O status será `queued`, `running`, `completed` ou `failed`. O recurso inclui início e término, páginas processadas e registros encontrados e gravados. Ao finalizar, o campo `errors` inclui as falhas que motivaram novas tentativas e, quando houver, o erro que encerrou a execução. Uma coleta que se recupera de uma falha mantém o status `completed`.

### Consultar citações

Quando o status for `completed`, filtre as citações e consulte o detalhe usando o ID retornado na listagem. Se a coleta ainda estiver em andamento, repita o bloco de status. Se terminar com `failed`, consulte o campo `errors`.

```bash
QUOTES_RESPONSE=$(curl -fsS "$BASE_URL/quotes?page=1&limit=20&author=Einstein&tag=thinking&q=world&sort=author&order=asc")
printf '%s\n' "$QUOTES_RESPONSE" | jq .
QUOTE_ID=$(printf '%s\n' "$QUOTES_RESPONSE" | jq -er '.data[0].id')
curl -fsS "$BASE_URL/quotes/$QUOTE_ID" | jq .
```

`GET /quotes` aceita:

- `page`: página, começando em 1 (padrão 1).
- `limit`: registros por página, entre 1 e 100 (padrão 20).
- `author`: busca parcial sem distinção de caixa.
- `tag`: nome exato da tag, sem distinção de caixa.
- `q`: busca parcial no texto da citação ou nome do autor.
- `sort`: `collectedAt`, `author` ou `text` (padrão `collectedAt`).
- `order`: `asc` ou `desc` (padrão `desc`).

Os filtros por autor e tag e a busca textual preservam os acentos, ignoram diferenças de caixa e aceitam formas Unicode equivalentes.

Parâmetros inválidos retornam `400`; IDs inexistentes retornam `404`. `/health` também verifica a conexão com SQLite e responde `503` caso o banco não esteja disponível.

## Persistência e coleta

Citações são deduplicadas por hash do texto e autor normalizados. As tags são atualizadas em cada coleta, e cada citação preserva `firstCollectedAt` e atualiza `lastUpdatedAt`/`collectedAt`. A URL do Goodreads é coletada do HTML de cada citação. Em bancos criados com a versão anterior, os links do Goodreads são preenchidos na próxima coleta autenticada.

O scraper lê o formulário de login para obter o token CSRF, envia as credenciais e verifica a sessão autenticada em cada página. A paginação segue o link `Next` e registra as URLs efetivas já visitadas. Se o próximo link voltar a uma página processada, a execução termina com `PAGINATION_LOOP`. Falhas transitórias de rede e respostas HTTP 429/5xx recebem novas tentativas limitadas. A perda da sessão, respostas inválidas e alterações na estrutura HTML encerram a execução com erro registrado.

Cada página e seus contadores são gravados em uma transação. Se a gravação falhar, o status indica falha e os contadores distinguem as citações encontradas das já gravadas.

## Testes

```bash
npm test
npm run test:coverage
```

Os testes usam fixtures e um servidor HTTP local simulado. Eles cobrem autenticação/CSRF/cookies, extração, paginação, retries, deduplicação, persistência, filtros, validação dos parâmetros, execução em background e endpoints. Nenhum teste depende da disponibilidade do site externo.

## Limitações e melhorias futuras

- O worker e a fila ficam na memória do processo. Coletas são serializadas enquanto a aplicação está ativa; execuções pendentes durante um reinício são marcadas como falhas e não são retomadas automaticamente.
- O estado persistido das execuções e os dados coletados ficam em SQLite. Para múltiplas réplicas ou maior volume, uma fila externa e um banco servidor podem ser adicionados.
- Seletores HTML dependem da estrutura pública do site. Se ela mudar, a execução falha com erro explícito para evitar registrar uma coleta vazia como sucesso.
- Agendamento periódico e métricas/dashboards não estão incluídos nesta versão.
